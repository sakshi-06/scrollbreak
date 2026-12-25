"""Offline tests for the agent loop and tools (no API calls). Run:  python3 -m unittest discover python -v"""

import json
import math
import unittest

import agent
from tools import calculate, validate_args, describe_tools, TOOL_SPECS


def scripted_llm(replies):
    """Fake LLM that returns canned replies and records the history it was sent each time."""
    seen = []

    def llm(history, on_delta=None, on_retry=None):
        if on_delta:
            on_delta(replies[len(seen)][:20])  # pretend the start of the reply streamed in
        seen.append(json.loads(json.dumps(history)))  # snapshot
        return replies[len(seen) - 1], {"promptTokenCount": 10, "candidatesTokenCount": 5}

    return llm, seen


class CalculateTests(unittest.TestCase):
    def test_fibonacci_exponentials(self):
        r = calculate("sum([exp(x) for x in [1, 1, 2, 3, 5, 8]])")
        self.assertAlmostEqual(r["result"], sum(math.exp(x) for x in [1, 1, 2, 3, 5, 8]), places=4)

    def test_basic_math(self):
        self.assertEqual(calculate("(214 - 30) / 8")["result"], 23)
        self.assertEqual(calculate("floor(214 / 10)")["result"], 21)

    def test_rejects_code_and_huge_powers(self):
        for bad in ["__import__('os').system('ls')", "open('x')", "9**9**9", "[].__class__"]:
            self.assertIn("error", calculate(bad), bad)

    def test_helpful_errors(self):
        self.assertIn("Division by zero", calculate("1/0")["error"])
        self.assertIn("e.g.", calculate("2 +")["error"])


class ValidateArgsTests(unittest.TestCase):
    def test_defaults_and_coercion(self):
        self.assertEqual(validate_args("get_scroll_stats", {}), ({"days": 7}, None))
        self.assertEqual(validate_args("get_scroll_stats", {"days": "3"}), ({"days": 3}, None))

    def test_errors_explain_the_fix(self):
        _, err = validate_args("get_reading_time", {})
        self.assertIn('Missing required argument "url"', err)
        self.assertIn("Example", err)
        _, err = validate_args("get_reading_time", {"url": "bread recipe"})
        self.assertIn("must be a full web address", err)
        _, err = validate_args("set_session_limit", {"minutes": 90})
        self.assertIn("between 1 and 30", err)
        _, err = validate_args("search_articles", {"query": "x"})
        self.assertIn("Unknown argument", err)
        _, err = validate_args("fly_to_moon", {})
        self.assertIn("Available tools", err)

    def test_every_tool_is_described(self):
        text = describe_tools()
        for s in TOOL_SPECS:
            self.assertIn(s["name"], text)


class AgentLoopTests(unittest.TestCase):
    def test_full_history_is_sent_every_call(self):
        llm, seen = scripted_llm([
            '{"thought": "need stats", "tool_name": "get_scroll_stats", "tool_arguments": {"days": 1}}',
            '{"thought": "now math", "tool_name": "calculate", "tool_arguments": {"expression": "42 / 10"}}',
            '{"thought": "done", "answer": "You scrolled 42 min = 4.2 articles."}',
        ])
        calls = []

        def browser(name, args):
            calls.append((name, args))
            return {"total_min": 42}

        s = agent.run_agent("How long did I scroll?", browser_tool=browser, llm=llm, save_log=False)
        self.assertTrue(s["ok"])
        self.assertEqual(s["tools_used"], ["get_scroll_stats", "calculate"])
        self.assertEqual(calls, [("get_scroll_stats", {"days": 1})])
        # Query 1 -> 1 message; Query 2 -> query + reply + tool result; Query 3 -> 5 messages
        self.assertEqual([len(h) for h in seen], [1, 3, 5])
        self.assertIn('"result": 4.2', seen[2][4]["parts"][0]["text"])

    def test_errors_go_back_to_the_llm(self):
        llm, seen = scripted_llm([
            "Sure! I'll check that for you.",                                       # not JSON
            '{"tool_name": "get_reading_time", "tool_arguments": {}}',             # missing url
            '{"tool_name": "teleport", "tool_arguments": {}}',                     # unknown tool
            '{"answer": "ok"}',
        ])
        s = agent.run_agent("q", llm=llm, save_log=False)
        self.assertTrue(s["ok"])
        self.assertIn("not valid JSON", seen[1][-1]["parts"][0]["text"])
        self.assertIn('Missing required argument \\"url\\"', seen[2][-1]["parts"][0]["text"])
        self.assertIn("Available tools", seen[3][-1]["parts"][0]["text"])

    def test_browser_tool_without_extension(self):
        llm, seen = scripted_llm(['{"tool_name": "get_scroll_stats", "tool_arguments": {}}', '{"answer": "x"}'])
        agent.run_agent("q", llm=llm, save_log=False)
        self.assertIn("only works from the ScrollBreak extension", seen[1][-1]["parts"][0]["text"])

    def test_show_picks_rejects_urls_no_tool_returned(self):
        llm, seen = scripted_llm([
            '{"tool_name": "calculate", "tool_arguments": {"expression": "1+1"}}',
            '{"tool_name": "show_picks", "tool_arguments": {"picks": [{"url": "https://made-up.example/a", "title": "A", "why": "b"}]}}',
            '{"answer": "ok"}',
        ])
        shown = []
        agent.run_agent("q", browser_tool=lambda n, a: shown.append(a) or {"shown": 1}, llm=llm, save_log=False)
        self.assertEqual(shown, [])  # never reached the card
        self.assertIn("did not come from any tool result", seen[2][-1]["parts"][0]["text"])

    def test_show_picks_schema_errors(self):
        _, err = validate_args("show_picks", {"picks": []})
        self.assertIn("1 or 2 items", err)
        _, err = validate_args("show_picks", {"picks": [{"url": "https://a.example/x", "title": "A"}]})
        self.assertIn("why", err)

    def test_partial_fields_while_streaming(self):
        self.assertEqual(agent.partial_fields('{"thought": "Checking your sta'), {"thought": "Checking your sta"})
        self.assertEqual(agent.partial_fields('{"thought": "ok", "answer": "You have \\"5'),
                         {"thought": "ok", "answer": 'You have "5'})

    def test_stops_after_max_steps(self):
        llm, _ = scripted_llm(['{"tool_name": "calculate", "tool_arguments": {"expression": "1+1"}}'] * 3)
        s = agent.run_agent("q", llm=llm, max_steps=3, save_log=False)
        self.assertFalse(s["ok"])
        self.assertEqual(s["trace"][-1]["type"], "fatal")

    def test_parse_reply_handles_fences_and_both_keys(self):
        self.assertEqual(agent.parse_reply('```json\n{"answer": "hi"}\n```')[0], {"answer": "hi"})
        self.assertIn("not both", agent.parse_reply('{"answer": "a", "tool_name": "calculate"}')[1])


if __name__ == "__main__":
    unittest.main()
