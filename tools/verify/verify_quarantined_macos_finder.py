"""Hosted native Finder/Archive Utility and relocated MCP acceptance."""
from contextlib import contextmanager
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import mkdtemp
import time
from zipfile import ZipFile

QUARANTINE = "com.apple.quarantine"
APP = "CutVoke.app"
ENGINE = Path("Contents/Resources/engine/cutvoke-engine")
EXECUTABLE_SUFFIX = "/CutVoke.app/Contents/MacOS/CutVoke"
BASE = {
    "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
    "HOME": str(Path.home()),
    "USER": os.environ.get("USER", ""),
    "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
    "LANG": "en_US.UTF-8",
}

FINDER_OPEN = """
on run argv
  tell application "Finder" to open (POSIX file (item 1 of argv) as alias)
end run
"""

FINDER_MOVE = """
on run argv
  set sourceFile to (POSIX file (item 1 of argv) as alias)
  set destinationFolder to (POSIX file (item 2 of argv) as alias)
  set sourcePath to POSIX path of sourceFile
  set destinationPath to POSIX path of destinationFolder
  tell application "Finder"
    activate
    select sourceFile
    activate
    repeat 40 times
      if frontmost and (count of selection) is 1 then
        if (POSIX path of ((item 1 of (get selection)) as alias)) is sourcePath then exit repeat
      end if
      delay 0.25
    end repeat
    if not frontmost then error number -2701
    if (count of selection) is not 1 then error number -2702
    if (POSIX path of ((item 1 of (get selection)) as alias)) is not sourcePath then error number -2703
  end tell
  tell application "System Events" to tell process "Finder" to keystroke "c" using command down
  delay 0.5
  if (POSIX path of (the clipboard as alias)) is not sourcePath then error number -2704
  tell application "Finder"
    make new Finder window to destinationFolder
    activate
    repeat 40 times
      if frontmost and (count of Finder windows) > 0 then
        if (POSIX path of ((target of front Finder window) as alias)) is destinationPath then exit repeat
      end if
      delay 0.25
    end repeat
    if not frontmost then error number -2705
    if (POSIX path of ((target of front Finder window) as alias)) is not destinationPath then error number -2706
  end tell
  tell application "System Events" to tell process "Finder" to keystroke "v" using {option down, command down}
end run
"""

FINDER_EVENT_MOVE = """
on run argv
  set sourceFile to (POSIX file (item 1 of argv) as alias)
  set destinationFolder to (POSIX file (item 2 of argv) as alias)
  tell application "Finder" to move sourceFile to destinationFolder
end run
"""

# Only the ordinary Internet-download confirmation for the validated app.
# Do not request Accessibility privileges, change policy or handle warnings.
OPEN_CONFIRMATION = """
set foundApp to false
set foundQuestion to false
set foundOrigin to false
set foundOpen to false
set foundCancel to false
set messageText to ""
tell application "System Events"
  if not UI elements enabled then return "unavailable"
  if not (exists process "CoreServicesUIAgent") then return "absent"
  tell process "CoreServicesUIAgent"
    if (count of windows) is not 1 then return "no unique dialog"
    set dialogWindow to window 1
    set elementsList to entire contents of dialogWindow
    repeat with elem in elementsList
      set elemRole to role of elem
      if elemRole is "AXStaticText" then
        set labelValue to value of elem
        if labelValue is not missing value then set messageText to messageText & " " & (labelValue as text)
      else if elemRole is "AXButton" then
        set buttonName to name of elem
        if buttonName is "Open" then
          set openButton to contents of elem
          set foundOpen to true
        end if
        if buttonName is "Cancel" then set foundCancel to true
      end if
    end repeat
  end tell
end tell
set foundApp to (messageText contains "“CutVoke”" or messageText contains "“CutVoke.app”")
set foundOrigin to (messageText contains "downloaded from the Internet")
set foundQuestion to (messageText contains "Are you sure you want to open it?")
if foundApp and foundOrigin and foundQuestion and foundOpen and foundCancel then
  tell application "System Events" to click openButton
  return "confirmed"
end if
return "app=" & (foundApp as text) & ", source=" & (foundOrigin as text) & ", question=" & (foundQuestion as text) & ", open=" & (foundOpen as text) & ", cancel=" & (foundCancel as text)
"""


class VerificationError(RuntimeError):
    pass


def need(condition, detail):
    if not condition:
        raise VerificationError(detail)


@contextmanager
def phase(name):
    try:
        yield
    except OSError as error:
        number = error.errno
        suffix = f" (errno {number})" if isinstance(number, int) else ""
        raise VerificationError(f"{name}: {type(error).__name__}{suffix}") from None
    except subprocess.TimeoutExpired:
        raise VerificationError(f"{name}: system command timed out") from None


@contextmanager
def isolated_fixture(runner_temp):
    with phase("create isolated fixture"):
        folder = Path(mkdtemp(prefix="cutvoke-finder-", dir=runner_temp))
    try:
        yield folder
    finally:
        try:
            shutil.rmtree(folder)
        except OSError as error:
            # An error removing a partial extraction must not hide the failure
            # that occurred before cleanup. The ephemeral runner owns this path.
            print(f"Fixture cleanup incomplete: {type(error).__name__} (errno {error.errno})",
                  file=sys.stderr, flush=True)


def mark_zip_quarantine(archive, stamp):
    mac_run("/usr/bin/xattr", "-w", QUARANTINE, stamp, str(archive))
    need(mac_run("/usr/bin/xattr", "-p", QUARANTINE, str(archive)) == stamp,
         "synthetic ZIP quarantine fixture missing")


def open_archive(archive):
    mac_run("/usr/bin/open", "-b", "com.apple.archiveutility", str(archive))


def expand_control(folder, stamp):
    archive = folder / "control.zip"
    value = b"CutVoke Archive Utility acceptance control\n"
    with phase("control ZIP prepare"):
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("cutvoke-control/message.txt", value)
        mark_zip_quarantine(archive, stamp)
    with phase("control ZIP open"):
        open_archive(archive)
    with phase("control output read"):
        output = folder / "cutvoke-control" / "message.txt"

        def control_ready():
            if not output.is_file():
                return False
            need(output.read_bytes() == value, "small control ZIP payload changed")
            return True

        wait_for_extraction(control_ready, "Archive Utility did not expand the small control ZIP", seconds=35)
    print("Archive Utility expanded the small control ZIP", flush=True)


def mac_run(*args, timeout=30):
    res = subprocess.run(args, env=BASE, capture_output=True, text=True, timeout=timeout)
    if res.returncode:
        # Apple event codes distinguish TCC denial and other macOS failures.
        codes = re.findall(r"\((-?\d+)\)", res.stderr)
        label = " ".join(Path(str(x)).name for x in args[:2] if str(x).startswith("/"))
        raise VerificationError(f"{label} returned {res.returncode}; macOS codes: {','.join(codes) or 'none'}")
    return res.stdout.strip()


def apple(text, *args):
    return mac_run("/usr/bin/osascript", "-e", text, *map(str, args))


def wait_for(test, failure, seconds=70):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if test():
            return
        time.sleep(0.25)
    raise VerificationError(failure)


def wait_for_extraction(test, failure, seconds):
    # Archive Utility can create a visible but not yet searchable parent.
    def accessible():
        try:
            return test()
        except PermissionError as error:
            if error.errno != errno.EACCES:
                raise
            return False

    wait_for(accessible, failure, seconds)


def archive_app(archive, bundle_only=False):
    relative = Path(APP) if bundle_only else Path(archive.stem) / APP
    member = (relative / ENGINE).as_posix()
    with ZipFile(archive) as zipped:
        engines = [info for info in zipped.infolist() if info.filename == member]
    need(len(engines) == 1 and bool((engines[0].external_attr >> 16) & 0o111),
         "ZIP inventory does not contain one executable at its contracted app path")
    return archive.parent / relative


def expand_with_archive_utility(archive, bundle_only=False):
    with phase("app-only ZIP inventory" if bundle_only else "production ZIP inventory"):
        app = archive_app(archive, bundle_only=bundle_only)
    # Explicitly target the system GUI unzip application. Finder opens and
    # moves the app, and no application is started by the smoke control.
    label = "app-only" if bundle_only else "production"
    with phase(f"{label} ZIP open"):
        open_archive(archive)
    engine = app / ENGINE

    try:
        with phase(f"{label} expansion status"):
            wait_for_extraction(lambda: engine.is_file() and os.access(engine, os.X_OK),
                                "Archive Utility did not produce the executable at the contracted path", seconds=210)
    except VerificationError:
        # Observe only the owned fixture. Do not let another permission error
        # while inspecting it replace the original phase error.
        try:
            folder = archive.parent
            root = app if bundle_only else app.parent
            print(f"Archive Utility {label} fixture status: "
                  f"zip_present={archive.is_file()}, root_present={root.is_dir()}, "
                  f"app_present={app.is_dir()}, engine_present={(app / ENGINE).is_file()}, "
                  f"unexpected_siblings={sum(p not in (archive, root) for p in folder.iterdir())}",
                  flush=True)
        except OSError as error:
            print(f"Cannot inspect expansion fixture: {type(error).__name__} (errno {error.errno})", flush=True)
        raise
    return app


def app_processes():
    lines = mac_run("/bin/ps", "-ww", "-axo", "pid=,comm=").splitlines()
    return [line for line in lines if line.rstrip().endswith(EXECUTABLE_SUFFIX)]


def wait_for_first_launch(config):
    # The desktop itself allows 90 seconds for engine startup. A prompt or
    # process alone is never evidence of readiness. Log no paths or UI text.
    start = time.monotonic()
    next_poll = start + 5
    prompt = "not checked"

    def ready():
        nonlocal next_poll, prompt
        if config.is_file() and config.stat().st_size > 0:
            return True
        now = time.monotonic()
        if now >= next_poll:
            next_poll = now + 15
            running = bool(app_processes())
            # A process may already exist while the OS is waiting for the
            # first-open decision. The app creates its profile on JS entry.
            profile_created = config.parent.is_dir()
            if not profile_created and prompt not in ("confirmed", "unavailable"):
                try:
                    prompt = mac_run("/usr/bin/osascript", "-e", OPEN_CONFIRMATION, timeout=8)
                except VerificationError as error:
                    # mac_run reports only the tool name, status and numeric
                    # OS codes. A progress window may close during inspection.
                    prompt = str(error)
                except subprocess.TimeoutExpired:
                    prompt = "inspection timeout"
            print(f"First open after {int(now - start)}s: running={running}, profile={profile_created}, "
                  f"engine_log={(config.parent / 'logs/engine.log').is_file()}, confirmation={prompt}", flush=True)
        return False

    wait_for(ready, "Finder first open did not reach the editor; inspect native prompt or startup", seconds=125)


def config_at(path):
    config = json.loads(path.read_text(encoding="utf-8"))["mcpServers"]["cutvoke"]
    command = Path(config["command"])
    need(command.is_absolute(), "generated MCP engine path is not absolute")
    need(command.is_file(), "generated MCP engine executable does not exist")
    return config


def verify_mcp(config, expected_engine, expected_home):
    need(Path(config["command"]).resolve(strict=True) == expected_engine.resolve(strict=True),
         "copied config points outside the installed app")
    args = config["args"]
    need(isinstance(args, list) and len(args) == 3 and args[:2] == ["mcp", "--data"],
         "unexpected command arguments in copied config")
    need(Path(args[2]).resolve().is_relative_to(expected_home), "copied MCP data path leaves the QA profile")
    config_env = config["env"]
    need(set(config_env) == {"CUTVOKE_HOME", "CUTVOKE_FONT_CACHE", "CUTVOKE_GPU_ACCELERATION"},
         "unexpected variables in the copied config")
    need(Path(config_env["CUTVOKE_HOME"]).resolve() == expected_home, "wrong profile in copied config")
    messages = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2024-11-05", "capabilities": {},
            "clientInfo": {"name": "cutvoke-finder-acceptance", "version": "1"}}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
    ]
    process = subprocess.run([config["command"], *args], text=True, env={**BASE, **config_env},
                             input="".join(json.dumps(m) + "\n" for m in messages),
                             capture_output=True, timeout=45)
    need(process.returncode == 0, f"installed MCP exited {process.returncode}")
    replies = {m.get("id"): m for m in map(json.loads, process.stdout.splitlines()) if "id" in m}
    need(set(replies) == {1, 2} and all("result" in m and "error" not in m for m in replies.values()),
         "MCP initialize or tools/list did not reply successfully")
    need(replies[1]["result"].get("protocolVersion") == "2024-11-05", "wrong MCP protocol")
    tools = {tool["name"] for tool in replies[2]["result"]["tools"]}
    need({"runtime", "media_import"} <= tools, "expected native MCP tools missing")


def fingerprint(app):
    """Compare signed bundle identity without printing file paths or hashes."""
    paths = ("Contents/Info.plist", "Contents/_CodeSignature/CodeResources",
             "Contents/MacOS/CutVoke", ENGINE.as_posix())
    values = []
    for name in paths:
        with (app / name).open("rb") as stream:
            values.append(hashlib.file_digest(stream, "sha256").digest())
    return tuple(values)


def verify_app(app, team):
    mac_run("/usr/bin/codesign", "--verify", "--deep", "--strict", str(app), timeout=120)
    certificate = subprocess.run(["/usr/bin/codesign", "-dv", "--verbose=4", str(app)],
                                 env=BASE, capture_output=True, text=True, check=True, timeout=30)
    fields = certificate.stderr.splitlines()
    need(f"TeamIdentifier={team}" in fields and
         any(line.startswith("Authority=Developer ID Application: ") for line in fields),
         "unpacked app lacks the expected Developer ID signature")
    mac_run("/usr/bin/xcrun", "stapler", "validate", str(app), timeout=90)
    mac_run("/usr/bin/syspolicy_check", "distribution", str(app), timeout=90)


def create_app_probe(archive, runner_temp, destination, team):
    # The original installed app is not changed. Use ditto only to recover the
    # source bundle for the private comparator, never as Finder acceptance.
    contracted = archive_app(archive).relative_to(archive.parent)
    with isolated_fixture(runner_temp) as recovery:
        mac_run("/usr/bin/ditto", "-x", "-k", str(archive), str(recovery), timeout=160)
        app = recovery / contracted
        verify_app(app, team)
        original = fingerprint(app)
        mac_run("/usr/bin/ditto", "-c", "-k", "--sequesterRsrc", "--keepParent",
                str(app), str(destination), timeout=160)
    need(destination.is_file(), "private app-only comparator is missing")
    return original


def verify(archive, runner_temp, install_dir, profile_base, expected_digest, team, bundle_only=False):
    config = profile_base / "profile/mcp-config.json"
    installed = install_dir / APP
    need(not profile_base.exists() and not installed.exists() and not app_processes(),
         "runner has a prior CutVoke install or profile")
    # The authenticated CLI download does not provide browser quarantine.
    # Give the two ZIPs the same synthetic flag, never the extracted app.
    stamp = f"0081;{int(time.time()):x};CutVoke QA;"
    with isolated_fixture(runner_temp) as control_folder:
        expand_control(control_folder, stamp)
    with isolated_fixture(runner_temp) as folder:
        with phase("original ZIP identity"):
            with archive.open("rb") as stream:
                need(hashlib.file_digest(stream, "sha256").hexdigest() == expected_digest,
                     "fixture source differs from the verified archive")
        if bundle_only:
            preserved = folder / "CutVoke-app-only-probe.zip"
            with phase("prepare private app-only comparator"):
                original = create_app_probe(archive, runner_temp, preserved, team)
            print("Prepared private app-only ZIP from verified signed and stapled bundle; not a release asset", flush=True)
        else:
            preserved = folder / archive.name
            with phase("production ZIP fixture prepare"):
                shutil.copyfile(archive, preserved)
                with preserved.open("rb") as stream:
                    need(hashlib.file_digest(stream, "sha256").hexdigest() == expected_digest,
                         "Finder fixture copy differs from the verified archive")
        with phase("set synthetic ZIP quarantine"):
            mark_zip_quarantine(preserved, stamp)
        print("verified archive and prepared explicitly synthetic download quarantine", flush=True)
        unpacked = expand_with_archive_utility(preserved, bundle_only=bundle_only)
        # No fallback xattr on the app and no removal or bypass of quarantine.
        with phase("inherited app quarantine"):
            wait_for(lambda: QUARANTINE in mac_run("/usr/bin/xattr", str(unpacked)).splitlines(),
                     "Archive Utility did not naturally propagate quarantine onto the app", seconds=20)
        with phase("validate Archive Utility output"):
            verify_app(unpacked, team)
            if bundle_only:
                need(fingerprint(unpacked) == original, "app-only comparator bundle identity differs after extraction")
        print("Archive Utility expanded the ZIP, quarantine propagated, signature, staple and system policy validated",
              flush=True)
        apple(FINDER_OPEN, unpacked)
        wait_for_first_launch(config)
        first = config_at(config)
        need(Path(first["command"]).as_posix().endswith("/" + APP + "/" + ENGINE.as_posix()),
             "first launch did not find the bundled engine")
        print("Finder first open reached the ready editor and wrote an MCP config, "
              f"translocated={'/AppTranslocation/' in first['command']}", flush=True)
        apple('tell application id "com.cutvoke.editor" to quit')
        wait_for(lambda: not app_processes(), "first launch did not quit", seconds=30)
        # Use Finder's Move Item Here with one verified selection on the
        # isolated host. An Apple Event move can leave the app translocated.
        before_move = fingerprint(unpacked)
        try:
            apple(FINDER_MOVE, unpacked, install_dir)
            print("Requested Finder Move Item Here", flush=True)
        except VerificationError as error:
            # A hosted desktop may not be able to focus the right window.
            # Only use the original Finder event with an intact source.
            need(not installed.exists() and unpacked.is_dir() and fingerprint(unpacked) == before_move,
                 "unexpected state after Finder selection failure")
            print(f"Finder keyboard workflow unavailable ({error}), using Finder move event", flush=True)
            apple(FINDER_EVENT_MOVE, unpacked, install_dir)
        wait_for(lambda: installed.is_dir() and not unpacked.exists(),
                 "Finder move to Applications did not finish", seconds=45)
        need(fingerprint(installed) == before_move, "moved app identity changed")
        previous_mtime = config.stat().st_mtime_ns
        apple(FINDER_OPEN, installed)
        wait_for(lambda: config.is_file() and config.stat().st_mtime_ns != previous_mtime and config.stat().st_size > 0,
                 "installed Finder launch did not refresh the MCP config", seconds=110)
        copied = config_at(config)
        print(f"Reopened after Finder move, translocated={'/AppTranslocation/' in copied['command']}, "
              f"installed_command={Path(copied['command']).resolve() == (installed / ENGINE).resolve()}", flush=True)
        need(first["command"] != copied["command"], "MCP command did not change after the move")
        apple('tell application id "com.cutvoke.editor" to quit')
        wait_for(lambda: not app_processes(), "installed app did not quit", seconds=30)
        verify_installed_mcp(copied, installed / ENGINE, profile_base)
        print("Finder relocated and reopened the app; external MCP initialize and tools/list passed with the app closed",
              flush=True)


def verify_installed_mcp(copied, engine, profile_base):
    if Path(copied["command"]).resolve() != engine.resolve(strict=True):
        # Test the documented manual remedy independently. Never treat this
        # as a pass for the untouched config or execute an unrelated path.
        verify_mcp({**copied, "command": str(engine)}, engine, profile_base)
        print("Manual installed MCP command passed initialize and tools/list with the app closed", flush=True)
        raise VerificationError("automatic MCP path differs from installed engine; manual command required")
    verify_mcp(copied, engine, profile_base)


def main():
    need(sys.platform == "darwin" and os.environ.get("GITHUB_ACTIONS") == "true", "hosted Mac QA only")
    need(not any(key in os.environ for key in ("GH_TOKEN", "GITHUB_TOKEN", "MACOS_P12_BASE64",
                                               "MACOS_NOTARY_APPLE_ID", "MACOS_NOTARY_APP_PASSWORD")),
         "the Finder probe must run without service credentials")
    root = Path(sys.argv[1]).resolve()
    data = json.loads((root / "download-info.json").read_text(encoding="utf-8"))
    name = data["filename"]
    need(re.fullmatch(r"CutVoke-\d+\.\d+\.\d+-macos-(arm64|x64)\.zip", name), "unexpected archive filename")
    runner_temp = Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)
    need(runner_temp.is_dir() and runner_temp.stat().st_uid == os.getuid(),
         "runner scratch is not an owned directory")
    applications = Path.home() / "Applications"
    applications.mkdir(exist_ok=True)
    need(applications.resolve() == applications, "unexpected symlink for hosted Applications")
    profile = Path.home() / "Library/Application Support/CutVoke"
    assessment = mac_run("/usr/sbin/spctl", "--status")
    need(assessment == "assessments enabled", "Gatekeeper assessments are not confirmed enabled on this host")
    print("Gatekeeper assessments enabled on this host; no policy settings changed", flush=True)
    need(len(sys.argv) == 2 or sys.argv[2:] == ["--app-only-probe"], "unexpected acceptance mode")
    verify(root / name, runner_temp, applications, profile, data["sha256"], data["signingTeamId"],
           bundle_only=len(sys.argv) == 3)


if __name__ == "__main__":
    try:
        main()
    except (VerificationError, OSError, KeyError, ValueError, subprocess.SubprocessError) as error:
        # Do not print config file contents, app stderr, subprocess input or secrets.
        message = str(error) if isinstance(error, VerificationError) else type(error).__name__
        print(f"Finder acceptance did not pass: {message}", file=sys.stderr)
        sys.exit(1)
