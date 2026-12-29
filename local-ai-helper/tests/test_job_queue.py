import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from job_queue import JobQueue, QuotaExceeded, prune_cache  # noqa: E402


def test_song_on_stage_goes_before_preloaded_songs():
    q = JobQueue()
    q.submit("next1", "a", False)
    q.submit("stage", "b", True)
    assert [q.pop(), q.pop(), q.pop()] == ["stage", "next1", None]


def test_two_rooms_on_stage_are_served_in_arrival_order():
    q = JobQueue()
    q.submit("a1", "a", True)
    q.submit("b1", "b", True)
    assert [q.pop(), q.pop()] == ["a1", "b1"]


def test_skipping_replaces_the_same_hosts_waiting_stage_song():
    q = JobQueue()
    q.submit("old", "a", True)
    dropped = q.submit("new", "a", True)
    assert dropped == ["old"]
    assert [q.pop(), q.pop()] == ["new", None]


def test_shared_song_survives_when_one_host_skips():
    q = JobQueue()
    q.submit("shared", "a", True)
    q.submit("shared", "b", True)
    assert q.submit("other", "a", True) == []
    assert q.pop() == "shared"


def test_resubmitting_upgrades_priority_without_duplicating():
    q = JobQueue()
    q.submit("x", "a", False)
    q.submit("y", "b", False)
    q.submit("y", "b", True)
    assert q.position("y") == 1
    assert [q.pop(), q.pop(), q.pop()] == ["y", "x", None]


def test_waiting_cap_drops_own_oldest_preload_only():
    q = JobQueue(max_waiting_per_requester=3)
    q.submit("other", "b", False)
    for v in ("s1", "s2", "s3"):
        q.submit(v, "a", False)
    assert q.submit("s4", "a", False) == ["s1"]
    assert q.position("other") == 1


def test_hourly_cap_counts_new_songs_and_expires():
    now = [0.0]
    q = JobQueue(max_per_hour=2, clock=lambda: now[0])
    q.submit("v1", "a", False)
    q.submit("v1", "a", True)  # same song again is free
    q.submit("v2", "a", False)
    with pytest.raises(QuotaExceeded):
        q.submit("v3", "a", False)
    q.submit("v3", "b", False)
    now[0] = 3601
    q.submit("v4", "a", False)


def test_overall_cap():
    q = JobQueue(max_total=1)
    q.submit("v1", "a", False)
    with pytest.raises(QuotaExceeded):
        q.submit("v2", "b", False)


def test_local_use_without_requester_is_unlimited():
    q = JobQueue(max_per_hour=1, max_waiting_per_requester=1)
    q.submit("v1", None, False)
    q.submit("v2", None, False)
    assert q.pop() == "v1" and q.pop() == "v2"


def test_prune_removes_least_recently_used_but_keeps_new_song(tmp_path):
    for i, name in enumerate(("old", "mid", "new")):
        d = tmp_path / name
        d.mkdir()
        (d / "no_vocals.mp3").write_bytes(b"x" * 100)
        os.utime(d, (i + 1, i + 1))
    assert prune_cache(tmp_path, 150, keep="old") == ["mid", "new"]
    assert (tmp_path / "old").is_dir()
