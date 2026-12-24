from __future__ import annotations

import argparse
import logging
import os
import sys
import tempfile
import threading
from contextlib import contextmanager, nullcontext
from pathlib import Path
from queue import Empty, Queue
from typing import Callable, Mapping

import engine_startup_log

# Opened before any third-party or project import so that an import or DLL failure
# in the installed engine leaves a traceback instead of only a dialog.
_STARTUP_LOG = engine_startup_log.begin(sys.argv[1:])
try:
    import uvicorn

    from brand import BRAND_NAME
    from local_engine_browser_approval import BrowserApprovalCoordinator, BrowserApprovalDataError
    from local_engine_preflight import (
        InstallerTargetPaths,
        collect_installer_target_preflight,
        collect_windows_preflight,
        inspect_fixed_port,
        read_installer_preflight_request,
        write_preflight_json,
    )
    from local_engine_security import PRODUCT_ID
    from ollama_utils import stop_embedded_ollama_server
    from web_local_engine_runtime import (
        WindowsNamedEvent,
        WindowsNamedMutex,
        apply_web_local_engine_environment,
        approve_browser_connection,
        build_web_local_engine_environment,
        confirm_browser_approval_recovery,
        engine_stop_event_name,
        installer_stop_event_name,
        load_web_local_engine_settings,
        make_pairing_code_presenter,
        pairing_helper_is_armed,
        pairing_mutex_name,
        production_web_origins,
        prepare_web_local_engine_data,
        resolve_web_local_engine_layout,
        request_installer_stop,
        signal_engine_stop,
        signal_windows_named_event,
        show_windows_message,
        validate_production_web_origin,
        windows_named_mutex_exists,
    )
except BaseException:
    _STARTUP_LOG.record_exception("import")
    raise


LOCAL_ENGINE_PORT = 17863
LOCAL_ENGINE_GRACEFUL_SHUTDOWN_SECONDS = 5
LOCAL_ENGINE_IDLE_CHECK_SECONDS = 15
WEB_START_URI = "lmo-meeting://start"
INSTALLER_MUTEX_NAME = "Local\\BarorokLocalEngineInstaller"


def _create_server(app) -> uvicorn.Server:
    return uvicorn.Server(uvicorn.Config(
        app=app,
        host="127.0.0.1",
        port=LOCAL_ENGINE_PORT,
        reload=False,
        log_level="info",
        log_config=None,
        timeout_graceful_shutdown=LOCAL_ENGINE_GRACEFUL_SHUTDOWN_SECONDS,
    ))


def _default_install_root() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent.parent
    return Path(__file__).resolve().parent.parent


def _configure_logging(log_path: Path) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(
        filename=log_path,
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        encoding="utf-8",
    )


def _run_startup_prompt(prompt: Callable[[], bool], cancelled: threading.Event | None) -> bool:
    if cancelled is None:
        return prompt()
    if cancelled.is_set():
        return False
    reply: Queue[bool | Exception] = Queue(maxsize=1)

    def ask() -> None:
        try:
            reply.put(prompt())
        except Exception as error:
            reply.put(error)

    # Only the dialog runs off the startup thread. Approval file writes stay on it.
    threading.Thread(target=ask, name="barorok-startup-prompt", daemon=True).start()
    while not cancelled.is_set():
        try:
            result = reply.get(timeout=0.05)
        except Empty:
            continue
        if cancelled.is_set():
            return False
        if isinstance(result, Exception):
            raise result
        return result
    return False


def _configure_browser_approvals(
    approvals: BrowserApprovalCoordinator, path: Path, origin: str, *, cancelled: threading.Event | None = None,
    startup_lock: threading.Lock | None = None,
) -> bool:
    recovery_prompt = confirm_browser_approval_recovery if cancelled is None else (
        lambda pending_origin: _run_startup_prompt(lambda: confirm_browser_approval_recovery(pending_origin), cancelled)
    )

    @contextmanager
    def guard_recovery_write():
        # Use the same lock as installer stop acknowledgement, after the dialog returns.
        with startup_lock if startup_lock is not None else nullcontext():
            if cancelled is not None and cancelled.is_set():
                raise BrowserApprovalDataError("Browser approval recovery was cancelled during startup")
            yield

    try:
        approvals.configure(
            path, production_web_origins(origin), approve_browser_connection,
            recovery_prompt=recovery_prompt, recovery_guard=guard_recovery_write,
        )
        return True
    except BrowserApprovalDataError:
        # The declined native recovery dialog already explains how to retry.
        logging.error("Saved browser approval recovery was declined")
    except (OSError, ValueError):
        logging.error("Saved browser approvals could not be loaded or recovered")
        try:
            _run_startup_prompt(lambda: show_windows_message(
                f"{BRAND_NAME} 연결 정보 확인 필요",
                "브라우저 연결 정보를 읽거나 복구하지 못했습니다. 연결은 차단된 상태로 유지됩니다.\n\n"
                "회의록·설정·모델과 기존 연결 정보 파일은 삭제하지 않았습니다.\n"
                "연결 프로그램을 다시 실행해 주세요. 문제가 계속되면 사용 지원에 문의해 주세요.",
            ), cancelled)
        except (OSError, RuntimeError):
            logging.error("Browser approval recovery error could not be displayed")
    return False


def _arguments(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Barorok Windows local engine")
    parser.add_argument("--origin", default=None)
    parser.add_argument("--engine-version", default=None)
    parser.add_argument("--install-root", default=str(_default_install_root()))
    parser.add_argument("--data-root", default=None)
    parser.add_argument("--default-config", default=None)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--pair", action="store_true")
    mode.add_argument("--stop", action="store_true")
    mode.add_argument("--stop-if-idle", action="store_true")
    mode.add_argument("--preflight-json", metavar="OUTPUT_PATH")
    mode.add_argument(
        "--installer-target-preflight-json",
        nargs=2,
        metavar=("REQUEST_PATH", "OUTPUT_PATH"),
    )
    return parser.parse_args(argv)


def _resolve_startup_settings(
    layout,
    args: argparse.Namespace,
    *,
    frozen: bool,
    environment: Mapping[str, str] = os.environ,
) -> tuple[str, str]:
    if frozen:
        return load_web_local_engine_settings(layout)
    configured_origin = args.origin or environment.get("LMO_WEB_ALLOWED_ORIGINS")
    configured_version = args.engine_version or environment.get("LMO_ENGINE_VERSION")
    if configured_origin and configured_version:
        return validate_production_web_origin(configured_origin), configured_version
    file_origin, file_version = load_web_local_engine_settings(layout)
    return (
        validate_production_web_origin(configured_origin or file_origin),
        configured_version or file_version,
    )


def _resolve_startup_layout(
    args: argparse.Namespace,
    *,
    frozen: bool,
    default_install_root: str | None = None,
):
    resolved_default_install_root = default_install_root or str(_default_install_root())
    if frozen and (
        args.install_root != resolved_default_install_root
        or args.data_root is not None
        or args.default_config is not None
    ):
        raise ValueError("Packaged local-engine paths cannot be overridden")
    return resolve_web_local_engine_layout(
        install_root=resolved_default_install_root if frozen else args.install_root,
        data_root=None if frozen else args.data_root,
    )


def _accept_installer_stop(layout, activity, has_background_work) -> bool:
    if activity.pause_if_idle():
        accepted = False
        try:
            if not has_background_work():
                accepted = signal_windows_named_event(installer_stop_event_name(layout, "Accepted"))
                return accepted
        finally:
            if not accepted:
                activity.resume()
    signal_windows_named_event(installer_stop_event_name(layout, "Busy"))
    return False


def _accept_inactivity_stop(activity, has_background_work) -> bool:
    # Background work without an open HTTP request also restarts the idle
    # countdown, so an analysis can finish safely after its browser is closed.
    if has_background_work():
        activity.record_activity()
        return False
    if not activity.pause_if_browser_idle():
        return False
    accepted = False
    try:
        # No new requests can enter while the background registries are checked.
        accepted = not has_background_work()
        return accepted
    finally:
        if not accepted:
            activity.resume(genuine_activity=True)


def main(argv: list[str] | None = None) -> int:
    worker_args = list(sys.argv[1:] if argv is None else argv)
    if "--web-start" in worker_args:
        # Protocol handlers are callable by arbitrary sites and applications.
        # Reject additional arguments before the generic CLI can interpret them.
        # Windows may canonicalize a URL with no path to a single trailing slash.
        if worker_args not in (["--web-start", WEB_START_URI], ["--web-start", WEB_START_URI + "/"]):
            _STARTUP_LOG.write("web-start rejected: invalid launch arguments")
            return 2
        launch_guard = WindowsNamedMutex(INSTALLER_MUTEX_NAME)
        if not launch_guard.acquire():
            _STARTUP_LOG.write("web-start rejected: installer active")
            return 4
        try:
            return _run_engine([], launch_guard=launch_guard)
        finally:
            launch_guard.release()
    return _run_engine(worker_args)


def _run_engine(worker_args: list[str], *, launch_guard: WindowsNamedMutex | None = None) -> int:
    if worker_args[:1] == ["--download-model"]:
        from model_download_worker import main as download_model
        return download_model(worker_args[1:])
    args = _arguments(worker_args)
    frozen = bool(getattr(sys, "frozen", False))
    if args.preflight_json:
        try:
            payload = collect_windows_preflight()
            write_preflight_json(args.preflight_json, payload)
        except (OSError, ValueError):
            return 2
        return 0
    if args.installer_target_preflight_json:
        request_path, output_path = args.installer_target_preflight_json
        try:
            request_generation, requirements = read_installer_preflight_request(request_path)
            layout = resolve_web_local_engine_layout()
            paths = InstallerTargetPaths(
                install=layout.install_root,
                staging=Path(tempfile.gettempdir()).resolve(),
                models=layout.models_dir,
                analysis_temp=layout.temp_dir,
                results=layout.results_dir,
                write_targets=(layout.install_root, layout.data_root),
            )
            payload = collect_installer_target_preflight(
                paths,
                requirements,
                request_generation=request_generation,
                port_reader=lambda: inspect_fixed_port(
                    port=LOCAL_ENGINE_PORT,
                    expected_product_id=PRODUCT_ID,
                    own_engine_marker=lambda: windows_named_mutex_exists(
                        pairing_mutex_name(layout)
                    ),
                ),
            )
            write_preflight_json(output_path, payload)
        except (OSError, RuntimeError, ValueError):
            return 2
        return 0
    layout = _resolve_startup_layout(args, frozen=frozen)
    if args.stop:
        # Signal acknowledgement only; installers also probe the mutex and port.
        return 0 if signal_engine_stop(layout) else 3
    if args.stop_if_idle:
        return 0 if request_installer_stop(layout) else 4
    origin, engine_version = _resolve_startup_settings(
        layout,
        args,
        frozen=frozen,
    )

    # --pair remains an alias for older installed shortcuts. Starting the engine
    # is sufficient: the configured web app connects without a code or dialog.
    default_config = args.default_config or str(layout.defaults_dir / "config.json")
    prepare_web_local_engine_data(layout, default_config_path=default_config)
    # Windows app virtualization can resolve a newly created data root differently.
    # Derive runtime paths and helper identities from the now-existing directory.
    layout = _resolve_startup_layout(args, frozen=frozen)
    runtime_environment = build_web_local_engine_environment(
        layout,
        origin=origin,
        engine_version=engine_version,
    )
    apply_web_local_engine_environment(runtime_environment)
    _configure_logging(layout.logs_dir / "engine.log")
    # Python logging does not capture native faults. Keep the crash handler and
    # its file open through backend imports, server startup and normal shutdown.
    _STARTUP_LOG.write("engine.log configured")

    mutex = WindowsNamedMutex(pairing_mutex_name(layout))
    if not mutex.acquire():
        return 0

    stop_event = WindowsNamedEvent(engine_stop_event_name(layout))
    installer_stop_event = WindowsNamedEvent(installer_stop_event_name(layout, "Request"), manual_reset=False)
    stop_watcher: threading.Thread | None = None
    installer_stop_watcher: threading.Thread | None = None
    idle_watcher: threading.Thread | None = None
    shutdown = threading.Event()
    startup_stop = threading.Event()
    startup_lock = threading.Lock()
    stop_serving: Callable[[], bool] | None = None
    inactivity_stopping = False

    def wait_for_installer_stop() -> None:
        while installer_stop_event.wait() and not shutdown.is_set():
            try:
                with startup_lock:
                    if stop_serving is None:
                        if signal_windows_named_event(installer_stop_event_name(layout, "Accepted")):
                            startup_stop.set()
                            logging.info("Installer cancelled startup before the engine began serving")
                            return
                    elif stop_serving():
                        logging.info("Installer requested shutdown while the engine was idle")
                        return
            except (OSError, RuntimeError):
                logging.exception("Installer shutdown request could not be acknowledged")

    try:
        stop_event.create()
        installer_stop_event.create()
        installer_stop_watcher = threading.Thread(
            target=wait_for_installer_stop, name="barorok-installer-stop", daemon=True,
        )
        installer_stop_watcher.start()
        if launch_guard is not None:
            # The installer can now negotiate an idle stop even during startup.
            launch_guard.release()
        from main import (
            LOCAL_ENGINE_PAIRING, LOCAL_ENGINE_BROWSER_APPROVAL, UPDATE_REQUEST_ACTIVITY, app,
            has_background_update_activity,
        )

        if startup_stop.is_set() or stop_event.wait(timeout_seconds=0):
            return 0

        approvals_configured = _configure_browser_approvals(
            LOCAL_ENGINE_BROWSER_APPROVAL, layout.config_dir / "browser-approvals.json", origin,
            cancelled=startup_stop, startup_lock=startup_lock,
        )
        if startup_stop.is_set():
            return 0
        if not approvals_configured:
            # Release the single-instance mutex through finally: launching the
            # normal shortcut again must offer recovery after a declined repair.
            return 2

        LOCAL_ENGINE_PAIRING.code_presenter = make_pairing_code_presenter(
            layout,
            origin=origin,
        )
        LOCAL_ENGINE_PAIRING.availability_check = lambda: pairing_helper_is_armed(
            layout,
            origin=origin,
        )
        server = _create_server(app)

        def wait_for_stop() -> None:
            if stop_event.wait():
                logging.info("Local-engine stop requested; waiting for server shutdown")
                server.should_exit = True

        stop_watcher = threading.Thread(
            target=wait_for_stop,
            name="barorok-local-engine-stop",
            daemon=True,
        )
        stop_watcher.start()

        def stop_idle_server() -> bool:
            if inactivity_stopping:
                # An installer arriving during an idle shutdown can proceed
                # once the already-stopping server and its listener are gone.
                return signal_windows_named_event(installer_stop_event_name(layout, "Accepted"))
            if not _accept_installer_stop(layout, UPDATE_REQUEST_ACTIVITY, has_background_update_activity):
                return False
            server.should_exit = True
            return True

        def stop_inactive_server() -> None:
            nonlocal inactivity_stopping
            while not shutdown.wait(LOCAL_ENGINE_IDLE_CHECK_SECONDS):
                with startup_lock:
                    if _accept_inactivity_stop(UPDATE_REQUEST_ACTIVITY, has_background_update_activity):
                        inactivity_stopping = True
                        logging.info("Local engine stopping after browser inactivity")
                        server.should_exit = True
                        return

        with startup_lock:
            if startup_stop.is_set():
                return 0
            stop_serving = stop_idle_server
            UPDATE_REQUEST_ACTIVITY.enable_browser_presence(start_idle_timer=launch_guard is not None)
            idle_watcher = threading.Thread(target=stop_inactive_server, name="barorok-local-engine-idle", daemon=True)
            idle_watcher.start()
        logging.info("Starting Barorok local engine on loopback port %s", LOCAL_ENGINE_PORT)
        server.run()
        logging.info("Local-engine server shutdown completed")
        return 0
    finally:
        try:
            shutdown.set()
            installer_stop_event.signal()
            stop_event.signal()
            if installer_stop_watcher is not None:
                installer_stop_watcher.join(timeout=2)
            if stop_watcher is not None:
                stop_watcher.join(timeout=2)
            if idle_watcher is not None:
                idle_watcher.join(timeout=2)
        finally:
            try:
                stop_embedded_ollama_server()
            finally:
                installer_stop_event.close()
                stop_event.close()
                mutex.release()


if __name__ == "__main__":
    try:
        exit_code = main()
    except BaseException:
        _STARTUP_LOG.record_exception("main")
        raise
    _STARTUP_LOG.finish(exit_code)
    raise SystemExit(exit_code)
