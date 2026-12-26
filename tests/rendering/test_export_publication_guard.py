from __future__ import annotations

import ctypes
import errno
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image

from cutvoke.domain.model import AssetReference, Clip, Track
from cutvoke.domain.rational import Rational
from cutvoke.editing.service import EditService
from cutvoke.interfaces.httpapi import HttpApi
from cutvoke.rendering.render import RenderService
from cutvoke.storage.store import ProjectStore

@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class PublicationRaceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = ProjectStore(str(self.root / "projects.sqlite"))
        self.addCleanup(self.store.close)
        self.service = EditService(self.store)
        self.addCleanup(self.service.close)
        self.renderer = RenderService(gpu_effects=False)
        self.renderer.gpu_acceleration = False
        self.api = HttpApi(self.service, render=self.renderer, media_dir=str(self.root / "media"))
        self.addCleanup(self.api.close)

    def _decode(self, path):
        return subprocess.check_output(["ffmpeg","-v","error","-i",str(path),"-map","0:v:0","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"], timeout=10)

    def _wait(self, project_id, job_id):
        deadline = time.monotonic()+60
        while time.monotonic()<deadline:
            status, body = self.api.handle("GET",f"/api/v1/projects/{project_id}/exports",{})
            self.assertEqual(status,200)
            job = next(j for j in body["jobs"] if j["jobId"]==job_id)
            if job["status"] not in {"queued","running"}:
                return job
            time.sleep(.025)
        self.fail("export timeout")

    def _actual(self, dense, overwrite, *, competing_at_publish=True):
        project = self.service.create_project("publication-race",width=96,height=64,fps=Rational.of(24))
        image = self.root / "red-source.png"
        Image.new("RGB",(96,64),"red").save(image)
        r=Rational.from_float
        project.sequence.tracks=[Track("v","video",clips=[
            Clip(f"v{i}",AssetReference("red",str(image)),r(i*.5),r((i+1)*.5),r(0)) for i in range(25 if dense else 2)
        ])]
        self.store.save(project)
        before=self.service.get_project(project.project_id).to_dict()
        competing=self.root/"unrelated-actual-clip.mp4"
        subprocess.run(["ffmpeg","-v","error","-y","-f","lavfi","-i","color=green:size=96x64:rate=24:duration=1","-c:v","libx264","-pix_fmt","yuv420p",str(competing)],check=True,timeout=15)
        existing_sha=hashlib.sha256(competing.read_bytes()).hexdigest()
        existing_rgb=self._decode(competing)
        out=self.root/("dense-race.mp4" if dense else "direct-race.mp4")
        assert not out.exists()
        verify=self.renderer._verify
        published=[]
        def verified(path,*args,**kwargs):
            result=verify(path,*args,**kwargs)
            if Path(path).name == ("final.mp4" if dense else "video.mp4"):
                self.assertFalse(out.exists())
                if competing_at_publish:
                    temp = self.root/"external-created.mp4"
                    shutil.copyfile(competing,temp)
                    os.replace(temp,out)
                published.append((str(path),hashlib.sha256(Path(path).read_bytes()).hexdigest()))
            return result
        self.renderer._verify=verified
        code, body=self.api.handle("POST",f"/api/v1/projects/{project.project_id}/exports",{"outPath":str(out),"quality":"low","versioned":not overwrite,"overwrite":overwrite})
        self.assertEqual(code,202,body)
        job=self._wait(project.project_id,body["jobId"])
        self.assertEqual(len(published),1,published)
        self.assertNotEqual(published[0][1],existing_sha)
        observed_sha=hashlib.sha256(out.read_bytes()).hexdigest()
        rgb=self._decode(out)
        self.assertEqual(self.service.get_project(project.project_id).to_dict(),before)
        self.assertFalse(Path(published[0][0]).parent.exists())
        if overwrite or not competing_at_publish:
            self.assertEqual(job["status"],"succeeded")
            self.assertEqual(observed_sha,published[0][1])
            self.assertNotEqual(rgb,existing_rgb)
        else:
            self.assertEqual(observed_sha,existing_sha,"no-overwrite export replaced intervening valid media")
            self.assertEqual(rgb,existing_rgb)
            self.assertEqual(job["status"],"failed")
            self.assertIsNone(job.get("result"))
            self.assertEqual(job["error"]["code"],"RENDER_FAILED")
            self.assertIn("output appeared before publication",job["error"]["message"])

    def test_no_overwrite_direct(self):
        self._actual(False,False)

    def test_no_overwrite_dense(self):
        self._actual(True,False)

    def test_explicit_overwrite_direct(self):
        self._actual(False,True)

    def test_explicit_overwrite_dense(self):
        self._actual(True,True)

    def test_unoccupied_direct(self):
        self._actual(False,False,competing_at_publish=False)

    def test_unoccupied_dense(self):
        self._actual(True,False,competing_at_publish=False)

class ExclusiveRenameTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.staged=self.root/"暂存成片.mp4"
        self.target=self.root/"最终成片.mp4"
        self.staged.write_bytes(b"stage")

    @staticmethod
    def failing_native(code):
        def fail(*args):
            ctypes.set_errno(code)
            return -1
        return Mock(side_effect=fail)

    def test_unsupported_filesystem_fails_closed(self):
        from cutvoke.rendering.render import RenderError, _publish_verified_video
        method="rename" if os.name=="nt" else "link"
        with patch("cutvoke.rendering.render._try_exclusive_rename",return_value=False), \
             patch(f"cutvoke.rendering.render.os.{method}",
                   side_effect=OSError(getattr(errno,"EOPNOTSUPP",errno.EINVAL),"simulated unsupported atomic publication")):
            with self.assertRaisesRegex(RenderError, "cannot safely publish without overwriting output"):
                _publish_verified_video(self.staged,self.target,overwrite=False)
        self.assertEqual(self.staged.read_bytes(),b"stage")
        self.assertFalse(self.target.exists())

    @unittest.skipUnless(os.name=="nt" or sys.platform.startswith("linux") or sys.platform=="darwin",
                         "actual native primitive on Windows, Linux or macOS")
    def test_actual_native_wrapper_moves_without_hardlink_and_rejects_existing(self):
        from cutvoke.rendering.render import _publish_verified_video, RenderError
        # Require the documented native primitive on these CI platforms. This
        # is not a fallback test and must not silently succeed through a link.
        with patch("cutvoke.rendering.render.os.link",side_effect=AssertionError("native path must not link")):
            _publish_verified_video(self.staged,self.target,overwrite=False)
            self.assertEqual(self.target.read_bytes(),b"stage")
            self.assertFalse(self.staged.exists())
            self.staged.write_bytes(b"next")
            with self.assertRaisesRegex(RenderError,"output appeared before publication"):
                _publish_verified_video(self.staged,self.target,overwrite=False)
        self.assertEqual(self.target.read_bytes(),b"stage")
        self.assertEqual(self.staged.read_bytes(),b"next")

    @unittest.skipUnless(sys.platform.startswith("linux"),"actual Linux primitive")
    def test_actual_linux_native_moves_without_hardlink_and_rejects_existing(self):
        from cutvoke.rendering.render import _try_exclusive_rename, _publish_verified_video, RenderError
        # Probe actual support on this test filesystem, not by OS label.
        if not _try_exclusive_rename(self.staged,self.target):
            self.skipTest("native no-replace rename unavailable here")
        self.assertEqual(self.target.read_bytes(),b"stage")
        self.assertFalse(self.staged.exists())
        self.staged.write_bytes(b"next")
        with patch("cutvoke.rendering.render.os.link",side_effect=AssertionError("no fallback on collision")):
            with self.assertRaisesRegex(RenderError,"output appeared before publication"):
                _publish_verified_video(self.staged,self.target,overwrite=False)
        self.assertEqual(self.target.read_bytes(),b"stage")
        self.assertEqual(self.staged.read_bytes(),b"next")

    @unittest.skipIf(os.name=="nt","POSIX fallback path")
    def test_unavailable_or_unsupported_native_uses_exclusive_link(self):
        from cutvoke.rendering.render import _publish_verified_video, RenderError
        # Missing symbol, unknown kernel syscall, unimplemented filesystem flag.
        unsupported=getattr(errno,"EOPNOTSUPP",errno.EINVAL)
        for library in (SimpleNamespace(),SimpleNamespace(renameat2=self.failing_native(errno.ENOSYS)),
                        SimpleNamespace(renameat2=self.failing_native(errno.EINVAL)),
                        SimpleNamespace(renameat2=self.failing_native(unsupported))):
            with self.subTest(library=library), \
                 patch("cutvoke.rendering.render.sys.platform","linux"), \
                 patch("cutvoke.rendering.render.ctypes.CDLL",return_value=library):
                _publish_verified_video(self.staged,self.target,overwrite=False)
                self.assertEqual(self.staged.read_bytes(),b"stage")
                self.assertEqual(self.target.read_bytes(),b"stage")
                self.target.unlink()
                self.target.write_bytes(b"external")
                with self.assertRaisesRegex(RenderError,"output appeared before publication"):
                    _publish_verified_video(self.staged,self.target,overwrite=False)
                self.assertEqual(self.target.read_bytes(),b"external")
                self.target.unlink()

    @unittest.skipIf(os.name=="nt","POSIX fallback path")
    def test_native_hard_errors_never_fall_back(self):
        from cutvoke.rendering.render import RenderError, _publish_verified_video
        self.target.write_bytes(b"external")
        for code in (errno.EEXIST,errno.EACCES,errno.EIO):
            native=self.failing_native(code)
            with self.subTest(code=code), \
                 patch("cutvoke.rendering.render.sys.platform","linux"), \
                 patch("cutvoke.rendering.render.ctypes.CDLL",return_value=SimpleNamespace(renameat2=native)), \
                 patch("cutvoke.rendering.render.os.link",side_effect=AssertionError("not unsupported")):
                with self.assertRaises(RenderError):
                    _publish_verified_video(self.staged,self.target,overwrite=False)
                native.assert_called_once_with(-100,os.fsencode(self.staged),-100,os.fsencode(self.target),1)
        self.assertEqual(self.target.read_bytes(),b"external")
        self.assertEqual(self.staged.read_bytes(),b"stage")

    def test_simulated_darwin_abi_and_errno(self):
        from cutvoke.rendering.render import _try_exclusive_rename
        # ABI dispatch only, not an actual macOS filesystem result.
        native=self.failing_native(getattr(errno,"ENOTSUP",errno.EINVAL))
        with patch("cutvoke.rendering.render.sys.platform","darwin"), \
             patch("cutvoke.rendering.render.ctypes.CDLL",return_value=SimpleNamespace(renamex_np=native)):
            self.assertFalse(_try_exclusive_rename(self.staged,self.target))
            native.assert_called_once_with(os.fsencode(self.staged),os.fsencode(self.target),4)
        native=self.failing_native(errno.EEXIST)
        with patch("cutvoke.rendering.render.sys.platform","darwin"), \
             patch("cutvoke.rendering.render.ctypes.CDLL",return_value=SimpleNamespace(renamex_np=native)):
            with self.assertRaises(FileExistsError):
                _try_exclusive_rename(self.staged,self.target)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.staged.read_bytes(),b"stage")

    def test_native_rejects_null_byte_without_calling_c(self):
        from cutvoke.rendering.render import _try_exclusive_rename
        with patch("cutvoke.rendering.render.sys.platform","linux"), \
             patch("cutvoke.rendering.render.ctypes.CDLL",side_effect=AssertionError("invalid pathname")):
            with self.assertRaisesRegex(ValueError,"null byte"):
                _try_exclusive_rename(self.staged,str(self.target)+"\0ignored")
        self.assertFalse(self.target.exists())
        self.assertEqual(self.staged.read_bytes(),b"stage")

if __name__=="__main__":
    unittest.main(verbosity=2)
