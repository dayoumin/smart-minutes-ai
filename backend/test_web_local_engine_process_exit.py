"""The engine really leaves memory: runs the server code as a separate program with the waiting times cut to seconds."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

if os.name == "nt":
    import _winapi

CREATE_NO_WINDOW = 0x08000000
SYNCHRONIZE_AND_TERMINATE = 0x00100001

# A temporary data folder gives the program its own mutex and event names, so it never meets an installed engine.
CHILD = r'''
import asyncio, json, os, socket, sys, types
from pathlib import Path
import ollama_utils, update_activity, web_local_engine_server as server
from starlette.applications import Starlette
from starlette.responses import PlainTextResponse
from windows_process_job import start_owned_process

root = Path(sys.argv[1])
with socket.socket() as probe:
    probe.bind(("127.0.0.1", 0))
    server.LOCAL_ENGINE_PORT = probe.getsockname()[1]
update_activity.HIDDEN_IDLE_SECONDS = 3
server.LOCAL_ENGINE_IDLE_CHECK_SECONDS = 0.2
# Shorter than what is left of the held request, or a request that nothing protects would still finish.
server.LOCAL_ENGINE_GRACEFUL_SHUTDOWN_SECONDS = 1
server.INSTALLER_MUTEX_NAME = f"Local\\BarorokExitTest-{os.getpid()}"
server._default_install_root = lambda: root / "install"


async def hold(_request):
    await asyncio.sleep(6)
    return PlainTextResponse("done")


activity, app = update_activity.UpdateRequestActivity(), Starlette()
app.add_route("/api/hold", hold)
app.add_middleware(update_activity.UpdateActivityMiddleware, activity=activity)
sys.modules["main"] = types.SimpleNamespace(
    app=app,
    UPDATE_REQUEST_ACTIVITY=activity,
    has_background_update_activity=lambda: False,
    LOCAL_ENGINE_PAIRING=types.SimpleNamespace(),
    LOCAL_ENGINE_BROWSER_APPROVAL=types.SimpleNamespace(configure=lambda *a, **k: None),
)
# Stands in for the Ollama that the engine starts itself.
process, job = start_owned_process(
    [sys._base_executable, "-c", "import time; time.sleep(60)"], creationflags=0x08000000)
ollama_utils._EMBEDDED_OLLAMA_PROCESS, ollama_utils._EMBEDDED_OLLAMA_JOB = process, job
print(json.dumps([server.LOCAL_ENGINE_PORT, os.getpid(), process.pid]), flush=True)
raise SystemExit(server.main(["--web-start", "lmo-meeting://start"]))
'''


@unittest.skipUnless(os.name == "nt", "the local engine runs on Windows")
class EngineProcessExitTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        config = Path(temp.name, "install", "defaults", "config.json")
        config.parent.mkdir(parents=True)
        config.write_text("{}", encoding="utf-8")
        backend = str(Path(__file__).resolve().parent)
        env = {
            **os.environ,
            "LOCALAPPDATA": str(Path(temp.name, "local")),
            "LMO_ENGINE_VERSION": "0.0.0",
            "LMO_WEB_ALLOWED_ORIGINS": "https://minutes.example",
            "PYTHONPATH": os.pathsep.join(filter(None, [backend, os.environ.get("PYTHONPATH")])),
        }
        # In a virtual environment sys.executable is only a launcher, so the program reports its own process id.
        self.launcher = subprocess.Popen(
            [sys.executable, "-B", "-c", CHILD, temp.name],
            env=env, text=True, stdout=subprocess.PIPE, creationflags=CREATE_NO_WINDOW)
        self.addCleanup(self.launcher.communicate)
        self.port, *pids = json.loads(self.launcher.stdout.readline())
        self.engine, self.ollama = (_winapi.OpenProcess(SYNCHRONIZE_AND_TERMINATE, False, pid) for pid in pids)
        for handle in (self.ollama, self.engine):
            self.addCleanup(self.finish, handle)

    def finish(self, handle):
        if not self.gone(handle, 0):
            _winapi.TerminateProcess(handle, 9)
        _winapi.CloseHandle(handle)

    def gone(self, handle, seconds):
        return _winapi.WaitForSingleObject(handle, seconds * 1000) == _winapi.WAIT_OBJECT_0

    def test_idle_engine_and_its_ollama_leave_memory(self):
        self.assertTrue(self.gone(self.engine, 20), "the unused engine is still running")
        self.assertTrue(self.gone(self.ollama, 2), "the engine left its Ollama behind")
        self.assertEqual(self.launcher.wait(5), 0)

    def test_open_request_postpones_the_exit(self):
        response = None
        while response is None and not self.gone(self.engine, 0):
            try:
                response = urllib.request.urlopen(f"http://127.0.0.1:{self.port}/api/hold", timeout=15)
            except urllib.error.URLError as error:
                if not isinstance(error.reason, ConnectionRefusedError):
                    raise
        self.assertIsNotNone(response, "the engine left before it could be used")
        with response:
            self.assertEqual(response.read(), b"done")
        self.assertTrue(self.gone(self.engine, 15), "the engine stays after the work is done")
        self.assertTrue(self.gone(self.ollama, 2), "the engine left its Ollama behind")

    def test_killed_engine_takes_its_ollama_with_it(self):
        _winapi.TerminateProcess(self.engine, 9)
        self.assertTrue(self.gone(self.engine, 5))
        self.assertTrue(self.gone(self.ollama, 5), "a crashed engine leaves Ollama in memory")


if __name__ == "__main__":
    unittest.main()
