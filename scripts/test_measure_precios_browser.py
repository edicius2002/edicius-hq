"""Run the isolated Chromium fixture suite. Pass --report to print its measured samples."""

import json
import sys
import unittest

from measure_precios_browser import measure_click, relay_path, summary
from playwright.sync_api import sync_playwright

LANDING = "http://precios.test/"
REPORT = "--report" in sys.argv
if REPORT:
    sys.argv.remove("--report")


class MeasurementTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.playwright = sync_playwright().start()
        cls.browser = cls.playwright.chromium.launch(channel="chrome")

    @classmethod
    def tearDownClass(cls):
        cls.browser.close()
        cls.playwright.stop()

    def run_scenario(self, scenario, mode):
        page = self.browser.new_page(viewport={"width": 1440, "height": 1000})

        unanswered = []

        def fixture(route):
            url = route.request.url
            if url == LANDING:
                route.fulfill(
                    content_type="text/html",
                    body="""
                    <a href="/precios-pe">Precios PE</a><script>
                    document.querySelector('a').onclick = e => {
                      e.preventDefault(); history.pushState(null,'','/precios-pe');
                      const f = document.createElement('iframe');
                      f.title = 'Precios PE'; f.style = 'width:100%;height:700px';
                      f.src = '/api/precios?path=/'; document.body.append(f);
                    }</script>""",
                )
                return
            path = relay_path(url, ("http", "precios.test"))
            if path == "/api/hq-ui/index.html":
                route.fulfill(
                    content_type="text/html",
                    body="""
                    <section id="featured-deals"><div>Loading</div></section>
                    <script>fetch('/api/precios?path=/api/deals%3Fq%3Dfixture')
                    .then(async r => {
                      const area = document.querySelector('section');
                      area.innerHTML = await r.text();
                      if (area.querySelector('[data-recover]'))
                        setTimeout(() => area.innerHTML = '<article class="tarjeta-deal"><span class="nombre-deal">Item</span><div class="deal-precios"><strong>S/12</strong></div></article>', 150);
                    });</script>""",
                )
            elif path == "/api/deals":
                if scenario == "pending":
                    unanswered.append(route)
                    return
                price = '<article class="tarjeta-deal"><span class="nombre-deal">Item</span><div class="deal-precios"><strong>S/12</strong></div></article>'
                payload = {
                    "offer": price,
                    "offscreen": '<div style="margin-top:250vh">' + price + "</div>",
                    "error": '<div class="sin-datos">Could not load recorded savings.</div>',
                    "recovered": '<div class="sin-datos" data-recover>Could not load recorded savings.</div>',
                    "empty": '<div class="sin-datos">No recorded opportunities for this category yet.</div>',
                }
                route.fulfill(
                    status=504 if scenario == "error" else 200, body=payload[scenario]
                )
            else:
                route.abort()

        try:
            page.route("**/*", fixture)
            page.goto(LANDING)
            sample = measure_click(page, mode, 900)
            expected = {
                "pending": "timeout",
                "offscreen": "timeout",
                "recovered": "error",
            }
            self.assertEqual(sample["first"], expected.get(scenario, scenario))
            self.assertEqual(
                [r["path"] for r in sample["requests"]],
                ["/api/hq-ui/index.html", "/api/deals"],
            )
            row = sample["requests"][1]
            self.assertEqual(
                row["state"], "pending" if scenario == "pending" else "finished"
            )
            if scenario == "error":
                self.assertEqual(row["status"], 504)
            if scenario == "recovered":
                self.assertGreater(
                    sample["visible_ms"]["offer"], sample["visible_ms"]["error"]
                )
            return sample
        finally:
            for route in unanswered:
                route.abort()
            page.close()

    def test_first_paint_and_waterfall(self):
        samples = []
        for scenario, mode in [
            ("offer", "cold"),
            ("empty", "warm"),
            ("error", "cold"),
            ("pending", "warm"),
            ("recovered", "warm"),
            ("offscreen", "cold"),
        ]:
            with self.subTest(scenario=scenario):
                samples.append(self.run_scenario(scenario, mode))

        groups = summary(samples)
        self.assertEqual(
            groups["cold"]["first_outcomes"],
            {"offer": 1, "empty": 0, "error": 1, "timeout": 1},
        )
        self.assertEqual(
            groups["warm"]["first_outcomes"],
            {"offer": 0, "empty": 1, "error": 1, "timeout": 1},
        )
        self.assertEqual(groups["cold"]["attempts_with_http_504"], 1)
        self.assertEqual(groups["warm"]["attempts_with_offer"], 1)
        self.assertEqual(groups["warm"]["attempts"], 3)
        if REPORT:
            print(
                json.dumps(
                    {
                        "source": "synthetic_fixture",
                        "window_ms": 900,
                        "attempts": samples,
                        "summary": groups,
                    },
                    indent=2,
                )
            )


if __name__ == "__main__":
    unittest.main()
