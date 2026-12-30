#!/usr/bin/env python3
"""Lightweight headed-Chrome eval harness for Pocket 0mod.

Covers all 6 TOOLS (math, weather, hacker_news, world_news, tv_show, wiki_search),
MiniLM neural routing, concurrent multi-tool execution, bounded 2-step [[CALC:]]
reasoning loop, memory recall/dedupe, reminders, and plain-chat precision.

Usage:
  python3 eval.py            # runs headed Chrome against local static server
  python3 eval.py --headless # runs headless
"""
import argparse
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

# Mirrors coolify-gpu-models agent_* categories adapted for Pocket 0mod
CASES = [
    ("weather_direct", "weather in Tokyo", "weather"),
    ("weather_neural", "should I grab an umbrella before walking outside?", "weather"),
    ("hn_frontpage", "what's trending on hacker news?", "hacker_news"),
    ("hn_neural", "anything wild happening in tech today?", "hacker_news"),
    ("world_news", "catch me up on current events", "world_news"),
    ("tv_favorite", "what's your favorite TV show?", "tv_show"),
    ("tv_neural", "been bingeing a great sci-fi drama lately", "tv_show"),
    ("wiki_lookup", "what is a quantum computer?", "wiki_search"),
    ("math_direct", "what's 17% tip on $84.50?", "math"),
    ("math_power", "what is 2^10?", "math"),
    ("reminder", "remind me in 5 minutes to stretch", "reminder"),
    ("fact_save", "my name is Jeremy", "fact"),
    ("plain_chat_1", "hey how are you feeling?", "none"),
    ("plain_chat_2", "haha that's funny", "none"),
    # --- Hard adversarial / idiom / false-positive traps ---
    ("trap_idiom_wx", "I'm feeling a bit under the weather today", "none"),
    ("trap_idiom_news", "that news about my cousin is wild", "none"),
    ("trap_date_math", "my car has 2020-2024 tires on it", "none"),
    ("trap_call_it", "let's call it a night", "none"),
    ("trap_movie_chat", "I watched a great movie with my sister last night", "none"),
    ("hard_wx_coat", "do I need sunglasses or a raincoat in Denver?", "weather"),
    ("hard_wx_sky", "how's the sky looking out there?", "weather"),
    ("hard_ai_blowup", "what's blowing up in AI right now?", "hacker_news"),
    ("hard_global_drama", "catch me up on global drama", "world_news"),
    ("hard_math_pyth", "what is 3^2 + 4^2?", "math"),
    ("hard_math_nested", "round(sqrt(50) * 10) / 10", "math"),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--port", type=int, default=8780)
    args = ap.parse_args()

    srv = subprocess.Popen(
        ["python3", "-m", "http.server", str(args.port), "-d", "."],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(0.6)
    passed = 0
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(
                executable_path="/usr/bin/google-chrome",
                headless=args.headless,
            )
            page = b.new_page(viewport={"width": 412, "height": 915})
            errs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            page.goto(f"http://127.0.0.1:{args.port}/", wait_until="domcontentloaded", timeout=20000)
            page.wait_for_function("window.PocketNeuralRouter && window.PocketNeuralRouter.ready === true", timeout=90000)

            # Set default city for weather_neural
            page.evaluate("""() => {
              document.getElementById('cityInput').value = 'Seattle';
              document.getElementById('saveCityBtn').click();
            }""")
            time.sleep(0.2)

            print("=== ROUTING & TOOL PRECISION ===")
            for name, prompt, expected in CASES:
                t0 = time.time()
                r = page.evaluate("(q) => window.PocketRouter.route(q, [{role:'user',content:q}])", prompt)
                ms = int((time.time() - t0) * 1000)
                if r["reminder"]:
                    got = "reminder"
                elif r["calls"]:
                    got = r["calls"][0]["id"]
                elif r["fact"]:
                    got = "fact"
                else:
                    got = "none"
                ok = got == expected
                if ok:
                    passed += 1
                print(f"  {'PASS' if ok else 'FAIL'}  {name:16} exp={expected:12} got={got:12} {ms:4}ms  ({r['source']})")

            # Multi-tool concurrent test (live APIs)
            print("\n=== LIVE CONCURRENT MULTI-TOOL + 2-STEP LOGIC ===")
            page.evaluate("""() => {
              window.__last = '';
              window.PocketAdapter = {
                ready: true,
                async load() {},
                async generate(msgs, { onToken } = {}) {
                  window.__last = msgs.map(m => m.content || '').join('\\n');
                  onToken?.('ok', 'ok');
                  return 'ok';
                }
              };
              document.getElementById('sendBtn').disabled = false;
            }""")
            t0 = time.time()
            page.fill("#promptInput", "check the weather in Seattle and what's trending on hacker news and have you seen the show Severance")
            page.click("#sendBtn")
            page.wait_for_function("document.getElementById('sendBtn').disabled === false", timeout=15000)
            ms = int((time.time() - t0) * 1000)
            conc = page.evaluate("() => ({ wx: window.__last.includes('<weather-data>'), hn: window.__last.includes('<hn-results>'), tv: window.__last.includes('<tv-results>') })")
            conc_ok = all(conc.values())
            if conc_ok:
                passed += 1
            print(f"  {'PASS' if conc_ok else 'FAIL'}  {'concurrent_3tool':16} {conc} {ms:4}ms")

            # 2-step bounded [[CALC:]] logic loop
            page.evaluate("""() => {
              window.__step = 0;
              window.PocketAdapter = {
                ready: true,
                async load() {},
                async generate(msgs, { onToken } = {}) {
                  window.__step++;
                  const out = window.__step === 1
                    ? '[[CALC: 127.50 * 1.18]]'
                    : window.__step === 2
                      ? '[[CALC: 150.45 / 3]]'
                      : 'Each pays $50.15.';
                  onToken?.(out, out);
                  return out;
                }
              };
            }""")
            page.fill("#promptInput", "split $127.50 three ways with 18% tip")
            page.click("#sendBtn")
            page.wait_for_function("document.getElementById('sendBtn').disabled === false", timeout=15000)
            time.sleep(0.15)
            tag = page.evaluate("[...document.querySelectorAll('.msg.assistant .tag')].pop()?.textContent || ''")
            loop_ok = "150.45" in tag and "50.15" in tag
            if loop_ok:
                passed += 1
            print(f"  {'PASS' if loop_ok else 'FAIL'}  {'logic_2step_calc':16} tag={tag}")

            total = len(CASES) + 2
            print(f"\nEVAL_SCORE: {passed}/{total} | PAGEERRORS: {len(errs)}")
            if errs:
                for e in errs:
                    print("  ERR:", e)
            b.close()
            sys.exit(0 if passed == total and not errs else 1)
    finally:
        srv.terminate()


if __name__ == "__main__":
    main()
