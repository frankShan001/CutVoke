import stat
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile, ZipInfo

from notarize_macos_staging import install_restored_app
from prepare_macos_signing import safe_inner


class RestoreAppTests(unittest.TestCase):
    root = "CutVoke-0.3.7-macos-x64"

    def fixture(self, temp):
        archive = temp / "submission.zip"
        with ZipFile(archive, "w") as z:
            z.writestr("CutVoke.app/Contents/Frameworks/Engine/Versions/A/engine", b"signed")
            link = ZipInfo("CutVoke.app/Contents/Frameworks/Engine/Versions/Current")
            link.create_system = 3
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            z.writestr(link, "A")
        return archive

    def test_accepts_bundle_symlinks_and_no_other_root(self):
        with TemporaryDirectory() as tmp:
            archive = self.fixture(Path(tmp))
            with ZipFile(archive) as z:
                safe_inner(z, "CutVoke.app", app_only=True)
            with ZipFile(archive, "a") as z:
                z.writestr("unexpected/readme", b"invalid payload root")
            with self.assertRaisesRegex(ValueError, "unexpected portable archive root"), ZipFile(archive) as z:
                safe_inner(z, "CutVoke.app", app_only=True)

    def test_replacement_preserves_unsigned_bundle_until_successful_verification(self):
        with TemporaryDirectory() as tmp:
            stage = Path(tmp)
            app = stage / self.root / "CutVoke.app"
            app.mkdir(parents=True)
            (app / "marker").write_text("unsigned")
            archive = self.fixture(stage)

            def ditto(argv, _timeout):
                restored = Path(argv[-1]) / "CutVoke.app"
                restored.mkdir()
                (restored / "marker").write_text("restored")

            def rejected(bundle, _team):
                self.assertEqual((bundle / "marker").read_text(), "restored")
                self.assertEqual((app / "marker").read_text(), "unsigned")
                raise ValueError("unexpected signing identity")

            with patch("notarize_macos_staging.run", side_effect=ditto), \
                    patch("notarize_macos_staging.signed", side_effect=rejected):
                with self.assertRaisesRegex(ValueError, "unexpected signing identity"):
                    install_restored_app(stage, {"root": self.root}, archive, "TEAM123456")
            self.assertEqual((app / "marker").read_text(), "unsigned")

            with patch("notarize_macos_staging.run", side_effect=ditto), \
                    patch("notarize_macos_staging.signed") as signature:
                install_restored_app(stage, {"root": self.root}, archive, "TEAM123456")
                signature.assert_called_once()
            self.assertEqual((app / "marker").read_text(), "restored")
