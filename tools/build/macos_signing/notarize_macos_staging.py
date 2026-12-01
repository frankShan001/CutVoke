"""Notarize and privately repackage an already distribution-signed CutVoke app.

The runner must already hold a dedicated notarytool profile and the exact
validated stage. This command neither creates credentials nor publishes.
"""
from argparse import ArgumentParser
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from prepare_macos_signing import digest, require, safe_inner
from sign_staged_macos import signed_matches
import zipfile

XCRUN = "/usr/bin/xcrun"
DITTO = "/usr/bin/ditto"
CODESIGN = "/usr/bin/codesign"


def run(args, seconds, *, checked=True, capture=False):
    return subprocess.run(args,timeout=seconds,check=checked,capture_output=capture,text=True)


def signed(app, team):
    run([CODESIGN,"--verify","--deep","--strict",str(app)],180)
    p=run([CODESIGN,"--display","--verbose=4",str(app)],30,capture=True)
    require(signed_matches(p.stdout+p.stderr,team,True),"app lacks the pinned Developer ID signature")


def notarize(staging, profile, keychain, team, out):
    require(sys.platform=="darwin","notarytool is macOS only")
    require(re.fullmatch(r"[A-Z0-9]{10}",team) and re.fullmatch(r"[A-Za-z0-9_.-]+",profile),
            "invalid Apple team or notary profile")
    require(keychain.is_file() and not keychain.is_symlink(), "missing isolated keychain")
    receipt=json.loads((staging/"receipt.json").read_bytes())
    name=receipt["root"]
    require(re.fullmatch(r"CutVoke-\d+\.\d+\.\d+-macos-(arm64|x64)",name),"invalid stage name")
    root=staging/name
    app=root/"CutVoke.app"
    require(app.is_dir() and not app.is_symlink(),"missing staged app")
    signed(app,team)
    out.mkdir(mode=0o700)
    with TemporaryDirectory(prefix="cutvoke-notary-") as temp:
        temp=Path(temp)
        submission=temp/"submission.zip"
        run([DITTO,"-c","-k","--sequesterRsrc","--keepParent",str(app),str(submission)],180)
        reply=run([XCRUN,"notarytool","submit",str(submission),"--keychain",str(keychain),"--keychain-profile",profile,
                   "--wait","--timeout","45m","--output-format","json"],2800, checked=False,capture=True)
        try:
            status=json.loads(reply.stdout)
        except (ValueError,TypeError):
            raise RuntimeError("Apple returned no readable receipt; nothing was packaged") from None
        submission_id=status.get("id")
        require(isinstance(submission_id,str) and re.fullmatch(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}",submission_id),
                "Apple did not return a valid submission ID")
        event=run([XCRUN,"notarytool","log",submission_id,"--keychain",str(keychain),"--keychain-profile",profile],90,capture=True)
        log=json.loads(event.stdout)
        # Store the exact service JSON for review, never its command or environment.
        (out/"notary-log.json").write_text(json.dumps(log,indent=2)+"\n","utf8")
        require(reply.returncode==0 and status.get("status")=="Accepted" and log.get("status")=="Accepted",
                "Apple did not accept the signed Mac payload")
        require(not log.get("issues"),"Apple reported notarization findings; review notary-log before proceeding")
        run([XCRUN,"stapler","staple",str(app)],180)
        run([XCRUN,"stapler","validate",str(app)],180)
        signed(app,team)

        # Only the distribution root metadata is written after stapling.
        build=root/"build-info.json"
        info=json.loads(build.read_bytes())
        require(info["commit"]==receipt["commit"] and info["platform"]==receipt["platform"]
                and info["version"]==receipt["version"],"unexpected staged provenance")
        info.update({"signature":"Developer ID Application; notarized and stapled","signingTeamId":team,
                     "notarySubmissionId":submission_id,"unsignedPortableSha256":receipt["portableSha256"]})
        build.write_text(json.dumps(info,indent=2)+"\n","utf8")
        manifest=root/"file-manifest.json"
        hashes={p.relative_to(root).as_posix():digest(p)
                for p in sorted(root.rglob("*")) if p!=manifest and p.is_file()}
        manifest.write_text(json.dumps(hashes,indent=2)+"\n","utf8")
        zipped=temp/(name+".zip")
        run([DITTO,"-c","-k","--sequesterRsrc","--keepParent",str(root),str(zipped)],180)
        with zipfile.ZipFile(zipped) as z:
            safe_inner(z,name)
        clean=temp/"clean"
        clean.mkdir()
        run([DITTO,"-x","-k",str(zipped),str(clean)],180)
        shipped=clean/name/"CutVoke.app"
        signed(shipped,team)
        run([XCRUN,"stapler","validate",str(shipped)],180)
        run(["/usr/bin/syspolicy_check","distribution",str(shipped)],180)
        ship=out/zipped.name
        import shutil
        shutil.copyfile(zipped,ship)
        sha=digest(ship)
        require(sha==digest(zipped),"final copy digest mismatch")
        (out/"SHA256SUMS.txt").write_text(f"{sha}  {ship.name}\n","ascii")
        info.update({"bytes":ship.stat().st_size,"sha256":sha,"filename":ship.name,
                     "files":len(hashes)+1,"quarantinedFinderLaunchAccepted":False})
        (out/"download-info.json").write_text(json.dumps(info,indent=2)+"\n","utf8")


if __name__=="__main__":
    p=ArgumentParser(description=__doc__)
    p.add_argument("staging",type=Path)
    p.add_argument("profile")
    p.add_argument("keychain",type=Path)
    p.add_argument("team")
    p.add_argument("out",type=Path)
    a=p.parse_args()
    notarize(a.staging,a.profile,a.keychain,a.team,a.out)

