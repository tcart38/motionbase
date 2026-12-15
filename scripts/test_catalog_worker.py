import unittest
from unittest.mock import Mock
from catalog_worker import supervise


class Recovery(unittest.TestCase):
    def test_lost_responses_and_context_reset(self):
        videos = iter([1, 2])
        done = []
        renewals = []
        unavailable = [True]
        decision = dict(outcome="review", ai_description="sample", evidence="00:00",
                        watched_full_video=True, tags=[])
        worker = Mock(side_effect=[OSError("context stopped"), decision, decision])

        def call(name, **args):
            if name == "catalog_runs":
                if unavailable:
                    unavailable.pop()
                    raise ConnectionError()
                return [dict(id=3, state="finished" if len(done) == 2 else "active")]
            if name == "taxonomy":
                return {}
            if name == "catalog_next":
                self.assertTrue(args["recover"])
                file_id = next(videos)
                return dict(lease=str(file_id), status="watch", file_id=file_id)
            if name == "catalog_renew":
                renewals.append(args["lease"])
            if name == "catalog_submit" and not args["dry_run"]:
                done.append(args["lease"])
                if len(done) == 1:
                    raise ConnectionError("lost acknowledgement")
                return dict(state="review")

        supervise(3, "test", "mock", call, worker, lambda _: None)
        self.assertEqual(done, ["1", "2"])
        self.assertEqual(renewals, ["1"])

    def test_paused_never_launches(self):
        worker = Mock()
        supervise(3, "test", "mock", lambda name: [dict(id=3, state="paused")], worker)
        worker.assert_not_called()
