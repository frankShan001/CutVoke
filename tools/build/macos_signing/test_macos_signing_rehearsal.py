import hashlib
import io
import json
from pathlib import Path
import plistlib
import stat
import struct
from tempfile import TemporaryDirectory
import unittest
import zipfile

from prepare_macos_signing import stage, validate_run
from sign_staged_macos import RENDERER, signed_matches

TARGET = "macos-arm64"
VERSION = "0.3.7"
SHA = "9" * 40
ROOT = f"CutVoke-{VERSION}-{TARGET}"
APP = ROOT + "/CutVoke.app"
ID = 98765
META = dict(commit=SHA, version=VERSION, platform=TARGET,
            runUrl=f"https://github.com/frankShan001/CutVoke/actions/runs/{ID}",
            signature="ad-hoc; no Developer ID; not notarized")


def inner(escape=False):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for parent,name in [("", "CutVoke"),("/"+RENDERER,"CutVoke Helper (Renderer)")]:
            z.writestr(f"{APP}{parent}/Contents/Info.plist",
                       plistlib.dumps({"CFBundleExecutable":name}))
            z.writestr(f"{APP}{parent}/Contents/MacOS/{name}",struct.pack("<4I",0xfeedfacf,0x100000c,0,2))
        z.writestr(ROOT+"/build-info.json",json.dumps(META))
        if escape:
            i=zipfile.ZipInfo(APP+"/escape")
            i.create_system=3
            i.external_attr=(stat.S_IFLNK|0o777)<<16
            z.writestr(i,"../../outside")
    return buf.getvalue()


class Rehearsal(unittest.TestCase):
    def test_stage_good_source_and_digest(self):
        self.check_wrapper()

    def test_rejects_symlink_escape(self):
        with self.assertRaisesRegex(ValueError,"leaves app"):
            self.check_wrapper(escape=True)

    def test_rejects_wrong_outer_digest(self):
        with self.assertRaisesRegex(ValueError,"archive bytes"):
            self.check_wrapper(wrong=True)

    def check_wrapper(self,escape=False,wrong=False):
        with TemporaryDirectory() as temp:
            root=Path(temp)
            f=root/"wrapper.zip"
            raw=inner(escape)
            h=hashlib.sha256(raw).hexdigest()
            with zipfile.ZipFile(f,"w") as z:
                z.writestr(ROOT+".zip",raw)
                z.writestr("SHA256SUMS.txt",f"{h}  {ROOT}.zip\n")
                z.writestr("download-info.json",json.dumps({**META,"filename":ROOT+".zip","bytes":len(raw),"sha256":h}))
            actual=hashlib.sha256(f.read_bytes()).hexdigest()
            report=stage(f,root/"out",SHA,TARGET,VERSION,ID,
                         {"size_in_bytes":f.stat().st_size,"digest":"sha256:"+("0"*64 if wrong else actual),"id":2})
            self.assertEqual(report["portableSha256"],h)
            self.assertEqual(report["plan"][-1]["path"],".")
            self.assertEqual(len(report["plan"]),2)

    def test_rejects_pr_triggered_source(self):
        run=dict(id=ID,workflow_id=386213262,path=".github/workflows/unix-packages.yml",
                 repository={"id":1371830626},head_repository={"id":1371830626},
                 status="completed",conclusion="success",head_branch="main",head_sha=SHA,event="pull_request")
        with self.assertRaisesRegex(ValueError,"not the exact successful main"):
            validate_run(run,[],ID,SHA,TARGET)

    def test_publisher_identity_is_not_ad_hoc_or_wrong_team(self):
        self.assertFalse(signed_matches("Signature=adhoc\nTeamIdentifier=not set", "1234567890",True))
        other=("TeamIdentifier=0000000000\nAuthority=Developer ID Application: Someone\n"
               "Timestamp=now\nCodeDirectory flags=0x10000(runtime)")
        self.assertFalse(signed_matches(other, "1234567890",True))
        self.assertTrue(signed_matches(other,"0000000000",True))


if __name__=="__main__":
    unittest.main()

