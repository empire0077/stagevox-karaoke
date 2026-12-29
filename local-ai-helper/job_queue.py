"""Waiting list for vocal separation, shared fairly between karaoke rooms."""

from __future__ import annotations

import shutil
import time
from collections import defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

HOUR = 3600


class QuotaExceeded(Exception):
    pass


@dataclass
class _Entry:
    video_id: str
    # requester -> True when the song is on that requester's stage right now
    requesters: dict[str | None, bool] = field(default_factory=dict)

    @property
    def priority(self) -> bool:
        return any(self.requesters.values())


class JobQueue:
    """Songs on stage first, preloaded songs after; FIFO inside each group.

    `requester` is the signed-in account. None means single-user local use,
    which has no limits.
    """

    def __init__(
        self,
        max_waiting_per_requester: int = 3,
        max_per_hour: int = 40,
        max_total: int = 100,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._stage: list[_Entry] = []
        self._preload: list[_Entry] = []
        self._recent: defaultdict[str, deque[float]] = defaultdict(deque)
        self._max_waiting = max_waiting_per_requester
        self._max_per_hour = max_per_hour
        self._max_total = max_total
        self._clock = clock

    def _find(self, video_id: str) -> _Entry | None:
        return next((e for e in self._stage + self._preload if e.video_id == video_id), None)

    def _discard(self, entry: _Entry) -> None:
        for lane in (self._stage, self._preload):
            if entry in lane:
                lane.remove(entry)

    def _release(self, entry: _Entry, requester: str) -> bool:
        """Withdraw one requester; True when nobody wants the song any more."""
        entry.requesters.pop(requester, None)
        if not entry.requesters:
            self._discard(entry)
            return True
        return False

    def _check_quota(self, requester: str) -> None:
        now = self._clock()
        recent = self._recent[requester]
        while recent and now - recent[0] >= HOUR:
            recent.popleft()
        if len(recent) >= self._max_per_hour:
            raise QuotaExceeded(
                f"ตัดเสียงครบ {self._max_per_hour} เพลงใหม่ในชั่วโมงนี้แล้ว กรุณารอสักครู่"
            )

    def submit(self, video_id: str, requester: str | None, priority: bool) -> list[str]:
        """Queue a song. Returns waiting songs dropped to make room for it."""
        entry = self._find(video_id)
        if entry is None or requester not in entry.requesters:
            if entry is None and len(self) >= self._max_total:
                raise QuotaExceeded("คิวตัดเสียงของระบบเต็ม กรุณาลองใหม่อีกครั้ง")
            if requester is not None:
                self._check_quota(requester)
                self._recent[requester].append(self._clock())

        if entry is None:
            entry = _Entry(video_id)
        entry.requesters[requester] = priority or entry.requesters.get(requester, False)

        lane = self._stage if entry.priority else self._preload
        if entry not in lane:
            self._discard(entry)
            lane.append(entry)

        dropped: list[str] = []
        if requester is not None:
            if priority:  # a room has one song on stage; the previous one was skipped
                for other in list(self._stage):
                    if other is not entry and other.requesters.get(requester):
                        if self._release(other, requester):
                            dropped.append(other.video_id)
            mine = [
                e
                for e in self._preload + self._stage
                if requester in e.requesters and e is not entry
            ]
            for other in mine[: max(0, len(mine) + 1 - self._max_waiting)]:
                if self._release(other, requester):
                    dropped.append(other.video_id)
        return dropped

    def pop(self) -> str | None:
        for lane in (self._stage, self._preload):
            if lane:
                return lane.pop(0).video_id
        return None

    def position(self, video_id: str) -> int:
        """1-based place in line, 0 when not waiting."""
        for i, entry in enumerate(self._stage + self._preload, start=1):
            if entry.video_id == video_id:
                return i
        return 0

    def __len__(self) -> int:
        return len(self._stage) + len(self._preload)


def prune_cache(cache_dir: Path, max_bytes: int, keep: str = "") -> list[str]:
    """Delete least recently played songs until the cache fits in max_bytes."""
    songs = []
    for d in cache_dir.iterdir():
        if d.is_dir():
            size = sum(f.stat().st_size for f in d.iterdir() if f.is_file())
            songs.append((d.stat().st_mtime, size, d))
    total = sum(size for _, size, _ in songs)
    removed: list[str] = []
    for _, size, d in sorted(songs, key=lambda s: s[0]):
        if total <= max_bytes:
            break
        if d.name == keep:
            continue
        shutil.rmtree(d, ignore_errors=True)
        total -= size
        removed.append(d.name)
    return removed
