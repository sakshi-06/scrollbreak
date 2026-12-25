"""Offline tests for python/ai.py. Run:  python3 -m unittest discover python -v"""

import copy
import json
import shutil
import subprocess
import unittest
from pathlib import Path

from ai import LIMITS, SUGGESTION_SCHEMA, build_prompt, parse_and_validate, partial_message, validate_suggestion

ROOT = Path(__file__).resolve().parent.parent

CANDIDATES = [
    {"title": "A", "url": "https://a.example/", "source": "x"},
    {"title": "B", "url": "https://b.example/", "source": "x"},
    {"title": "C", "url": "https://c.example/", "source": "x"},
    {"title": "D", "url": "https://d.example/", "source": "x"},
]
GOOD = {
    "message": "You have scrolled X for 15 minutes. Here is something better.",
    "picks": [
        {"url": "https://a.example/", "title": "A", "why": "Because."},
        {"url": "https://b.example/", "title": "B", "why": "Because."},
        {"url": "https://c.example/", "title": "C", "why": "Because."},
    ],
    "offline_idea": "Walk around the block.",
}


def good():
    return copy.deepcopy(GOOD)


class ValidatorTests(unittest.TestCase):
    def test_accepts_valid_reply(self):
        self.assertEqual(validate_suggestion(good(), CANDIDATES), [])

    def test_rejects_invented_urls(self):  # a schema alone cannot catch this
        r = good()
        r["picks"][1]["url"] = "https://made-up.example/"
        errs = validate_suggestion(r, CANDIDATES)
        self.assertEqual(len(errs), 1)
        self.assertRegex(errs[0], r"picks\[1\]\.url .* not one of the candidate URLs")

    def test_rejects_duplicates_and_wrong_count(self):
        r = good()
        r["picks"] = [r["picks"][0], r["picks"][0]]
        errs = "\n".join(validate_suggestion(r, CANDIDATES))
        self.assertIn("exactly 3 items", errs)
        self.assertIn("duplicate", errs)

    def test_rejects_missing_wrong_type_extra_and_long(self):
        r = good()
        del r["offline_idea"]
        r["message"] = "x" * 400
        r["picks"][0]["why"] = 42
        r["extra"] = True
        errs = "\n".join(validate_suggestion(r, CANDIDATES))
        self.assertIn('"offline_idea" must be a non-empty string', errs)
        self.assertIn('"message" is 400 chars', errs)
        self.assertIn("picks[0].why must be a non-empty string", errs)
        self.assertIn('Unexpected field "extra"', errs)

    def test_reports_invalid_json_instead_of_raising(self):
        r = parse_and_validate('{"message": "cut off', CANDIDATES)
        self.assertFalse(r["json_ok"])
        self.assertIn("not valid JSON", r["errors"][0])

    def test_accepts_json_in_fences(self):
        r = parse_and_validate("```json\n" + json.dumps(GOOD) + "\n```", CANDIDATES)
        self.assertEqual(r["errors"], [])

    def test_partial_message_while_streaming(self):
        self.assertEqual(partial_message('{"message": "You have scro'), "You have scro")
        self.assertEqual(partial_message('{"message": "Line \\"quoted\\" and \\'), 'Line "quoted" and ')
        self.assertEqual(partial_message('{"pic'), "")


@unittest.skipUnless(shutil.which("node"), "node not installed")
class ParityWithExtensionTests(unittest.TestCase):
    """The extension runs ../ai.js; make sure this Python port sends the model exactly the same thing."""

    def test_prompt_schema_and_limits_match_ai_js(self):
        args = {"site": "Instagram", "minutes": 17, "interests": " cooking, running ", "candidates": CANDIDATES}
        script = (
            "const m = await import(process.argv[1]);"
            "const a = JSON.parse(process.argv[2]);"
            "console.log(JSON.stringify({schema: m.SUGGESTION_SCHEMA, limits: m.LIMITS, prompt: m.buildPrompt(a)}));"
        )
        out = subprocess.run(
            ["node", "--input-type=module", "-e", script, (ROOT / "ai.js").as_uri(), json.dumps(args)],
            capture_output=True, text=True, check=True,
        ).stdout
        js = json.loads(out)
        system, user = build_prompt(**args)
        self.assertEqual(js["schema"], SUGGESTION_SCHEMA)
        self.assertEqual(js["limits"], LIMITS)
        self.assertEqual(js["prompt"]["system"], system)
        self.assertEqual(js["prompt"]["user"], user)


if __name__ == "__main__":
    unittest.main()
