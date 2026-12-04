from __future__ import annotations

import asyncio
import threading
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from enum import Enum, auto
from typing import Any


AnalysisSourceKey = tuple[str, int, int]


class AnalysisCancelledError(RuntimeError):
    pass


class AnalysisSourceActiveError(ValueError):
    pass


class _JobPhase(Enum):
    ADMISSION = auto()
    READY = auto()
    WORKER = auto()


@dataclass
class _AnalysisJob:
    event: threading.Event
    phase: _JobPhase
    source: AnalysisSourceKey | None
    hotwords_fingerprint: str
    action: str | None = None


class AnalysisJobRegistry:
    def __init__(self) -> None:
        self._jobs: dict[str, _AnalysisJob] = {}
        self._lock = threading.Lock()

    def _find_by_source(self, source: AnalysisSourceKey | None) -> tuple[str, str] | None:
        if source is None:
            return None
        for job_id, job in self._jobs.items():
            if job.source == source:
                return job_id, job.hotwords_fingerprint
        return None

    def active_source(self, source: AnalysisSourceKey | None) -> tuple[str, str] | None:
        with self._lock:
            return self._find_by_source(source)

    def create(
        self, job_id: str, *, admission_pending: bool = False,
        source: AnalysisSourceKey | None = None, hotwords_fingerprint: str = "",
    ) -> threading.Event:
        cancel_event = threading.Event()
        with self._lock:
            if self._find_by_source(source) is not None:
                raise AnalysisSourceActiveError()
            if job_id in self._jobs:
                raise ValueError(f"Analysis job already exists: {job_id}")
            phase = _JobPhase.ADMISSION if admission_pending else _JobPhase.READY
            self._jobs[job_id] = _AnalysisJob(cancel_event, phase, source, hotwords_fingerprint)
        return cancel_event

    def cancel(self, job_id: str, action: str = "stop") -> bool:
        return self.cancel_with_admission(job_id, action)[0]

    def cancel_with_admission(self, job_id: str, action: str = "stop") -> tuple[bool, bool]:
        """Accept cancellation and snapshot ownership before admission can be claimed."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return False, False
            job.action = action
            job.event.set()
            return True, job.phase is _JobPhase.ADMISSION

    def claim_admission(self, job_id: str, cancel_event: threading.Event) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if (job is None or job.event is not cancel_event or job.phase is not _JobPhase.ADMISSION
                    or cancel_event.is_set()):
                return False
            job.phase = _JobPhase.READY
            return True

    def get_action(self, job_id: str) -> str | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.action if job else None

    def start_worker(
        self, job_id: str, cancel_event: threading.Event, worker: Callable[[], Coroutine[Any, Any, None]],
    ) -> asyncio.Task[None] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job.event is not cancel_event or job.phase is not _JobPhase.READY:
                return None
            job.phase = _JobPhase.WORKER
        entered = False

        async def run_worker() -> None:
            nonlocal entered
            entered = True
            await worker()

        coroutine = run_worker()
        try:
            task = asyncio.create_task(coroutine)
        except BaseException:
            coroutine.close()
            self.remove(job_id, cancel_event)
            raise

        def release_if_never_entered(_: asyncio.Task[None]) -> None:
            if not entered:
                self.remove(job_id, cancel_event)

        task.add_done_callback(release_if_never_entered)
        return task

    def release_unstarted(self, job_id: str, cancel_event: threading.Event) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job and job.event is cancel_event and job.phase is not _JobPhase.WORKER:
                del self._jobs[job_id]

    def release_after_cleanup(
        self, job_id: str, cancel_event: threading.Event | None, cleanup: Callable[[], None],
        outstanding: asyncio.Future | None,
    ) -> None:
        """Keep ownership until native work and staged-file cleanup have both finished."""
        def finish(future: asyncio.Future | None = None) -> None:
            try:
                if future is not None and not future.cancelled():
                    future.exception()
                cleanup()
            finally:
                if cancel_event is not None:
                    self.remove(job_id, cancel_event)

        if outstanding is not None and not outstanding.done():
            outstanding.add_done_callback(finish)
        else:
            finish(outstanding)

    def remove(self, job_id: str, cancel_event: threading.Event | None = None) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or (cancel_event is not None and job.event is not cancel_event):
                return
            del self._jobs[job_id]

    def has(self, job_id: str) -> bool:
        with self._lock:
            return job_id in self._jobs

    def has_active(self) -> bool:
        """Admission, cancellation and cleanup still own the entry until remove()."""
        with self._lock:
            return bool(self._jobs)
