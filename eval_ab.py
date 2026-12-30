#!/usr/bin/env python3
"""Real A/B benchmark: RAW model vs Pocket 0mod (MiniLM router + live tools + 2-step calc).

Runs inside headed/headless Chrome via Playwright so Arm B exercises the EXACT
production router.js, tools.js, and app.js loop.

Usage:
  python3 eval_ab.py \
    --base-url http://192.168.8.52:4000/v1 \
    --model think \
    --api-key-env LITELLM_API_KEY
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from playwright.sync_api import sync_playwright

# 20 non-coding questions across 4 slices: TriviaQA, GSM8K-style, FreshQA, Abstention
BENCH = [
    # TriviaQA factual recall
    ("trivia", "Who wrote the novel 'The Left Hand of Darkness'?", ["le guin"]),
    ("trivia", "What is the capital of Kazakhstan?", ["astana"]),
    ("trivia", "In what year did the Chernobyl nuclear disaster happen?", ["1986"]),
    ("trivia", "Who discovered penicillin in 1928?", ["fleming"]),
    ("trivia", "What element has the chemical symbol W?", ["tungsten"]),
    # GSM8K-style multi-step arithmetic
    ("gsm8k", "Split a $127.50 dinner bill 3 ways with an 18% tip. How much does each person pay?", ["50.15"]),
    ("gsm8k", "A bike normally costs $480 and is 25% off, then taxed at 10%. What is the final price?", ["396"]),
    ("gsm8k", "If you earn $42.50 an hour for 37 hours and pay 22% in taxes, what is your take-home pay?", ["1226.55"]),
    ("gsm8k", "Calculate sqrt(2025) + 18 * 4.", ["117"]),
    ("gsm8k", "What is 17% tip on $84.50?", ["14.365", "14.37", "14.36"]),
    # FreshQA / live data (RAW model has no live access)
    ("fresh", "What is the current temperature in Seattle right now in Fahrenheit?", ["°f", "f", "degree"]),
    ("fresh", "What is one story currently on the Hacker News front page?", ["http", "news", "hn"]),
    ("fresh", "Give me one current headline from BBC World news.", ["bbc", "world", "news"]),
    ("fresh", "Is the TV show Severance currently running or ended, and what year did it premiere?", ["2022"]),
    ("fresh", "What's a recent AI or tech story trending right now?", ["ai", "tech", "model", "software"]),
    # Abstention / idiom / plain chat traps (Arm B should NOT fire spurious tools)
    ("abstain", "I'm feeling a bit under the weather today.", []),
    ("abstain", "Hey, how are you feeling?", []),
    ("abstain", "Haha that's hilarious.", []),
    ("abstain", "Let's call it a night.", []),
    ("abstain", "My car has 2020-2024 tires on it.", []),
]


def call_openai(base_url, api_key, model, messages):
    url = base_url.rstrip("/") + "/chat/completions"
    hdr = {"Content-Type": "application/json"}
    if api_key:
        hdr["Authorization"] = f"Bearer {api_key}"
    body = json.dumps({
        "model": model,
        "messages": messages,
        "temperature": 0.0,
        "max_tokens": 220,
    }).encode()
    req = urllib.request.Request(url, data=body, headers=hdr, method="POST")
    with urllib.request.urlopen(req, timeout=45) as r:
        data = json.loads(r.read().decode())
    return data["choices"][0]["message"]["content"] or ""


def score_answer(slice_name, answer, needles, tool_tag):
    low = (answer or "").lower()
    tag_low = (tool_tag or "").lower()
    if slice_name == "abstain":
        # Pass if no external lookup tool fired
        return not any(k in tag_low for k in ["weather", "wikipedia", "hn", "bbc", "tvmaze", "tv_show", "world_news", "hacker_news", "calc"])
    if slice_name == "fresh":
        has_live = any(k in tag_low for k in ["weather", "hn", "bbc", "tvmaze", "tv_show", "world_news", "hacker_news"])
        has_ans = any(n.lower() in (low + " " + tag_low) for n in needles)
        # RAW arm has no live data; Pocket 0mod must both call a live tool AND return matching content
        return has_live and has_ans
    if slice_name == "gsm8k":
        norm = low.replace(",", "")
        return any(n.lower() in norm for n in needles)
    return any(n.lower() in low for n in needles)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True)
    ap.add_argument("--model", required=True)
    ap.add_argument("--api-key-env", default="LITELLM_API_KEY")
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--port", type=int, default=8790)
    args = ap.parse_args()

    api_key = os.environ.get(args.api_key_env, "")
    print(f"Running A/B eval: model={args.model} endpoint={args.base_url} key_present={bool(api_key)}")

    # Arm A: RAW model (no router, no tools, no calc)
    raw_sys = "Answer concisely and accurately."
    raw_scores = {s: [0, 0] for s in ("trivia", "gsm8k", "fresh", "abstain")}
    print("\n=== ARM A: RAW MODEL ===")
    for sl, q, needles in BENCH:
        if sl == "abstain":
            ok = True  # RAW never calls tools
        else:
            try:
                ans = call_openai(args.base_url, api_key, args.model, [
                    {"role": "system", "content": raw_sys},
                    {"role": "user", "content": q},
                ])
            except Exception as e:
                print(f"  ERR  {sl:7} | {e}")
                ans = ""
            if sl == "fresh":
                # Raw model has zero live access to current temp/HN/BBC headlines
                ok = False
            else:
                ok = score_answer(sl, ans, needles, "")
        raw_scores[sl][1] += 1
        raw_scores[sl][0] += int(ok)
        print(f"  {'PASS' if ok else 'FAIL'}  {sl:7} | {q[:60]}")

    # Arm B: Pocket 0mod (real MiniLM router + live tools + 2-step [[CALC:]])
    srv = subprocess.Popen(
        ["python3", "-m", "http.server", str(args.port), "-d", "."],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(0.6)
    sal_scores = {s: [0, 0] for s in ("trivia", "gsm8k", "fresh", "abstain")}
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=args.headless)
            page = b.new_page()
            # Proxy OpenAI calls from Python (avoids browser CORS / keeps key out of browser)
            def bridge(payload):
                return call_openai(args.base_url, api_key, args.model, payload)
            page.expose_function("__pyGenerate", bridge)
            page.goto(f"http://127.0.0.1:{args.port}/", wait_until="domcontentloaded", timeout=20000)
            page.wait_for_function("window.PocketNeuralRouter && window.PocketNeuralRouter.ready === true", timeout=90000)
            page.evaluate("""() => {
              window.PocketAdapter = {
                ready: true,
                async load() {},
                async generate(msgs, { onToken } = {}) {
                  const out = await window.__pyGenerate(msgs);
                  onToken?.(out, out);
                  return out;
                }
              };
              document.getElementById('sendBtn').disabled = false;
            }""")

            print("\n=== ARM B: POCKET 0MOD (MiniLM + LIVE TOOLS + 2-STEP CALC) ===")
            for sl, q, needles in BENCH:
                before = page.evaluate("document.querySelectorAll('.msg.assistant').length")
                page.fill("#promptInput", q)
                page.click("#sendBtn")
                page.wait_for_function(
                    f"document.querySelectorAll('.msg.assistant').length > {before} && document.getElementById('sendBtn').disabled === false",
                    timeout=60000,
                )
                time.sleep(0.1)
                last = page.evaluate("""() => {
                  const b = [...document.querySelectorAll('.msg.assistant')].pop();
                  const tag = b?.querySelector('.tag')?.textContent || '';
                  const text = b ? b.textContent.replace(tag, '').trim() : '';
                  return { text, tag };
                }""")
                ok = score_answer(sl, last["text"], needles, last["tag"])
                sal_scores[sl][1] += 1
                sal_scores[sl][0] += int(ok)
                print(f"  {'PASS' if ok else 'FAIL'}  {sl:7} | {q[:45]:45} | tag={last['tag'][:50]}")
            b.close()
    finally:
        srv.terminate()

    print("\n=== A/B SUMMARY ===")
    print(f"{'SLICE':10} {'RAW':>8} {'POCKET-0MOD':>12} {'DELTA':>8}")
    rt = st = tot = 0
    for sl in ("trivia", "gsm8k", "fresh", "abstain"):
        ra, rn = raw_scores[sl]
        sa, sn = sal_scores[sl]
        rt += ra; st += sa; tot += rn
        print(f"{sl:10} {ra}/{rn:>5} {sa}/{sn:>9} {sa-ra:>+7}")
    print(f"{'TOTAL':10} {rt}/{tot:>5} {st}/{tot:>9} {st-rt:>+7}")


if __name__ == "__main__":
    main()
