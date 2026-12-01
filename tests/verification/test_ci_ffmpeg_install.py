from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('ci_ffmpeg', Path(__file__).resolve().parents[2] / 'tools/verify/install_ci_ffmpeg.py')
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
EC2 = 'http://us-east-2.ec2.archive.ubuntu.com/ubuntu/'
ARCHIVE = 'https://archive.ubuntu.com/ubuntu/'
METADATA = ('Package: ffmpeg\nArchitecture: amd64\nVersion: 7:6.1.1-3ubuntu5\n'
            'Filename: pool/universe/f/ffmpeg/ffmpeg_6.1.1-3ubuntu5_amd64.deb\n'
            'Size: 1900000\nSHA256: ' + 'a' * 64 + '\n')
SOURCE = ('Types: deb\nURIs: ' + guard.MIRROR_URI + '\n'
          'Suites: noble noble-updates noble-backports\nComponents: main universe restricted multiverse\n'
          'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n\n'
          'Types: deb\nURIs: http://security.ubuntu.com/ubuntu/\nSuites: noble-security\n'
          'Components: main universe restricted multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n')


def probe_paths(args):
    return tuple(Path(args[args.index(flag) + 1]) for flag in ('--output', '--dump-header'))


def write_probe_files(args, length=guard.PROBE_BYTES, total=1900000):
    body, headers = probe_paths(args)
    body.write_bytes(b'x' * length)
    headers.write_text(f'Content-Range: bytes 0-{guard.PROBE_BYTES-1}/{total}\n')


class MirrorInstall(unittest.TestCase):
    def test_configured_candidates_only(self):
        self.assertEqual(guard.candidates(EC2 + '\tpriority:1\n' + ARCHIVE + '\tpriority:2'), [EC2, ARCHIVE])
        azure = 'http://azure.archive.ubuntu.com/ubuntu/'
        for primary in (EC2, azure):
            self.assertEqual(guard.candidates(primary + '\tpriority:1\n' + ARCHIVE +
                '\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3'), [primary, ARCHIVE])

    def test_hosted_us_west_2_mirror_list_still_selects_only_canonical_https(self):
        west = 'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/'
        regional = (west + '\tpriority:1\n' + ARCHIVE
                    + '\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n')
        urls = guard.candidates(regional)
        self.assertEqual(urls, [west, ARCHIVE])
        with redirect_stdout(io.StringIO()), patch.object(guard, 'probe', return_value=2) as probe:
            path = Path('/unused')
            self.assertEqual(guard.select(urls, 'file', 1, path, probe), ARCHIVE)
            probe.assert_called_once_with(ARCHIVE, 'file', 1, path)
        for bad in (regional.replace('.ubuntu.com/ubuntu/', '.ubuntu.com.evil/ubuntu/', 1),
                    regional + west,
                    regional + EC2):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                guard.candidates(bad)
        with patch.object(guard, 'probe') as unused, self.assertRaises(RuntimeError):
            guard.select(guard.candidates(west), 'file', 1, Path('/unused'), unused)
        unused.assert_not_called()

    def test_hosted_us_east_1_is_inventory_not_a_download_fallback(self):
        east = 'http://us-east-1.ec2.archive.ubuntu.com/ubuntu/'
        regional = (east + '\tpriority:1\n' + ARCHIVE
                    + '\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n')
        urls = guard.candidates(regional)
        self.assertEqual(urls, [east, ARCHIVE])
        with redirect_stdout(io.StringIO()), patch.object(guard, 'probe', return_value=2) as probe:
            path = Path('/unused')
            self.assertEqual(guard.select(urls, 'file', 1, path, probe), ARCHIVE)
            probe.assert_called_once_with(ARCHIVE, 'file', 1, path)
        with patch.object(guard, 'probe') as unused, self.assertRaises(RuntimeError):
            guard.select(guard.candidates(east), 'file', 1, Path('/unused'), unused)
        unused.assert_not_called()
        for bad in (regional.replace('.ubuntu.com/ubuntu/', '.ubuntu.com.evil/ubuntu/', 1),
                    regional + east, regional + EC2):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                guard.candidates(bad)

    def test_reject_urls(self):
        for bad in ('https://archive.ubuntu.com.evil/ubuntu/', 'https://evil@archive.ubuntu.com/ubuntu/',
                    'https://archive.ubuntu.com:443/ubuntu/', 'https://archive.ubuntu.com/ubuntu/?x=1',
                    'https://archive.ubuntu.com/ubuntu/../', 'file:///ubuntu/', ARCHIVE+'#x',
                    ARCHIVE+'\n'+ARCHIVE, 'https://azure.archive.ubuntu.com.evil/ubuntu/',
                    'http://us-west-1.ec2.archive.ubuntu.com/ubuntu/',
                    'http://archive.ubuntu.com/ubuntu/\n'+ARCHIVE, '', 'http://127.0.0.1/ubuntu/'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                guard.candidates(bad)

    def test_package_metadata(self):
        path, size = guard.package_metadata(METADATA)
        self.assertTrue(path.endswith('.deb'))
        self.assertEqual(size, 1900000)
        for bad in (METADATA.replace('pool/universe/', '../pool/universe/'),
                    METADATA.replace('6.1.1', '7.1.5'), METADATA.replace('1900000', '512'),
                    METADATA.replace('SHA256:', 'MD5sum:'), METADATA.replace('_amd64.deb', '_amd64.deb?x')):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                guard.package_metadata(bad)

    def test_select_canonical_only_without_ranking_or_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            calls = []
            def qualified(url, *_):
                calls.append(url)
                return 3
            self.assertEqual(guard.select([EC2, ARCHIVE], 'file', 1, Path(d), qualified), ARCHIVE)
            self.assertEqual(calls, [ARCHIVE])
            calls.clear()
            def failed(url, *_):
                calls.append(url)
                raise ValueError('failed')
            with self.assertRaises(RuntimeError):
                guard.select([EC2, ARCHIVE], 'file', 1, Path(d), failed)
            self.assertEqual(calls, [ARCHIVE])

    def test_missing_exact_configured_canonical_stops_before_probe(self):
        for urls in ([EC2], ['http://archive.ubuntu.com/ubuntu/'], []):
            with self.subTest(urls=urls), patch.object(guard, 'probe') as unused:
                with self.assertRaises(RuntimeError):
                    guard.select(urls, 'file', 1, Path('/unused'), unused)
                unused.assert_not_called()

    def test_range_probe_limits_and_failures(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            def fake(args, **kwargs):
                self.assertIn('--max-time', args)
                self.assertEqual(args[args.index('--max-time') + 1], '15')
                self.assertNotIn('--location', args)
                self.assertEqual(kwargs['timeout'], 17)
                write_probe_files(args)
                return SimpleNamespace(returncode=0, stdout='206 1.5')
            self.assertEqual(guard.probe(ARCHIVE, 'file', 1900000, root, fake), 1.5)
            for output in ('302 1.0', '200 1.0', '206 14.0'):
                def bad(args, **kwargs):
                    fake(args, **kwargs)
                    return SimpleNamespace(returncode=0, stdout=output)
                with self.subTest(output=output), self.assertRaises(ValueError):
                    guard.probe(ARCHIVE, 'file', 1900000, root, bad)
            with self.assertRaises(ValueError):
                guard.probe(ARCHIVE, 'file', 1900000, root,
                    lambda *a, **k: SimpleNamespace(returncode=28, stdout=''))

    def test_qualified_range_timing_does_not_change_floor(self):
        for total, ttfb, expected_ttfb in (
                ('4.0', '3.9', 3900), ('4.2', '3.9', 3900), ('4.2', '0.2', 200),
                ('4.2', '', None), ('4.0', '', None), ('4.0', '4.1', None),
                ('4.0', 'NaN', None), ('4.0', '-1', None), ('4.0', '0.1 EXTRA', None),
                ('4.0', 'https://private.example/a?token=canary', None)):
            with self.subTest(total=total, ttfb=ttfb), tempfile.TemporaryDirectory() as d:
                calls = []
                def curl(args, **kwargs):
                    calls.append(args[-1])
                    self.assertEqual(args[args.index('--write-out') + 1],
                                     '%{http_code} %{time_total} %{time_starttransfer}')
                    write_probe_files(args)
                    return SimpleNamespace(returncode=0, stdout=f'206 {total} {ttfb}')
                def probe(*args):
                    return guard.probe(*args, run=curl)
                output = io.StringIO()
                with redirect_stdout(output):
                    if float(total) > 4:
                        with self.assertRaisesRegex(RuntimeError, 'no fallback or installation'):
                            guard.select([EC2, ARCHIVE], 'file', 1900000, Path(d), probe)
                    else:
                        self.assertEqual(guard.select([EC2, ARCHIVE], 'file', 1900000, Path(d), probe),
                                         ARCHIVE)
                self.assertEqual(calls, [ARCHIVE + 'file'])
                records = [json.loads(line) for line in output.getvalue().splitlines()]
                timings = [record for record in records if record.get('probe') == 'qualified-range']
                self.assertEqual(timings, [{'probe': 'qualified-range',
                    'outcome': 'pass' if float(total) <= 4 else 'below-floor',
                    'elapsed_ms': round(float(total) * 1000), 'ttfb_ms': expected_ttfb}])
                self.assertNotIn('canary', output.getvalue())

    def test_unqualified_response_does_not_emit_range_timing(self):
        for status, length, total in (('200', guard.PROBE_BYTES, 1900000),
                                      ('206', 123, 1900000), ('206', guard.PROBE_BYTES, 1900001)):
            with self.subTest(status=status, length=length, total=total), tempfile.TemporaryDirectory() as d:
                def curl(args, **kwargs):
                    write_probe_files(args, length, total)
                    return SimpleNamespace(returncode=0, stdout=f'{status} 1.5 0.2')
                output = io.StringIO()
                with redirect_stdout(output), self.assertRaisesRegex(ValueError, 'range/size mismatch'):
                    guard.probe(ARCHIVE, 'file', 1900000, Path(d), curl)
                self.assertEqual(output.getvalue(), '')

    def test_canonical_timeout_retries_once_with_fresh_response(self):
        for fresh_response in (True, False):
            with self.subTest(fresh_response=fresh_response), tempfile.TemporaryDirectory() as d:
                root = Path(d)
                calls = []
                paths = []

                def curl(args, **kwargs):
                    body, headers = probe_paths(args)
                    self.assertFalse(body.exists())
                    self.assertFalse(headers.exists())
                    paths.append((body, headers))
                    calls.append(([arg for arg in args if arg not in (str(body), str(headers))],
                                  kwargs))
                    if len(calls) == 1:
                        # Even fully populated files from a timeout cannot
                        # supply the fresh 206 response for the retry.
                        write_probe_files(args)
                        return SimpleNamespace(returncode=28, stdout='')
                    if fresh_response:
                        write_probe_files(args)
                    return SimpleNamespace(returncode=0, stdout='206 1.5')

                def probe(*args):
                    return guard.probe(*args, run=curl)

                if fresh_response:
                    self.assertEqual(guard.select([EC2, ARCHIVE], 'file', 1900000, root, probe),
                                     ARCHIVE)
                else:
                    with self.assertRaisesRegex(RuntimeError, 'no fallback or installation') as error:
                        guard.select([EC2, ARCHIVE], 'file', 1900000, root, probe)
                    self.assertRegex(str(error.exception.__cause__), 'range/size mismatch')
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0], calls[1])
                self.assertEqual(calls[0][0][-1], ARCHIVE + 'file')
                for first, second in zip(*paths):
                    self.assertNotEqual(first, second)

    def test_only_second_curl_timeout_qualifies_for_snapshot(self):
        with tempfile.TemporaryDirectory() as d:
            calls = []

            def curl(args, **kwargs):
                calls.append(args[-1])
                return SimpleNamespace(returncode=28, stdout='')

            with self.assertRaises(guard._CanonicalTimeout) as error:
                guard.select([EC2, ARCHIVE], 'file', 1900000, Path(d),
                             lambda *args: guard.probe(*args, run=curl))
            self.assertRegex(str(error.exception.__cause__), r'failed \(28\)')
            self.assertEqual(calls, [ARCHIVE + 'file'] * 2)

    def test_non_curl_timeout_failures_are_not_retried(self):
        for status, stdout in ((22, ''), (60, ''), (0, '302 1.0'), (0, '206 4.1'),
                               (0, 'malformed'), (None, '')):
            with self.subTest(status=status, stdout=stdout), tempfile.TemporaryDirectory() as d:
                calls = []

                def curl(args, **kwargs):
                    calls.append(args[-1])
                    if status is None:
                        raise subprocess.TimeoutExpired(args, kwargs['timeout'])
                    write_probe_files(args)
                    return SimpleNamespace(returncode=status, stdout=stdout)

                with self.assertRaisesRegex(RuntimeError, 'no fallback or installation'):
                    guard.select([EC2, ARCHIVE], 'file', 1900000, Path(d),
                                 lambda *args: guard.probe(*args, run=curl))
                self.assertEqual(calls, [ARCHIVE + 'file'])

    def test_task_local_sources_preserve_authentication(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); etc = root/'etc'; parts = etc/'sources.list.d'; parts.mkdir(parents=True)
            (parts/'ubuntu.sources').write_text(SOURCE)
            target = root/'task'; target.mkdir()
            args = guard.source_copy(etc, target, ARCHIVE)
            self.assertEqual((parts/'ubuntu.sources').read_text(), SOURCE)
            self.assertEqual((target/'sources.list.d/ubuntu.sources').read_text(), SOURCE.replace(guard.MIRROR_URI, ARCHIVE))
            self.assertTrue(any('Dir::State::lists=' in a for a in args))
            self.assertFalse(any('trusted' in a.lower() or 'unauthenticated' in a.lower() for a in args))

    def test_unknown_authentication_fails(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);etc=root/'etc';parts=etc/'sources.list.d';parts.mkdir(parents=True)
            for source in (SOURCE.replace('Signed-By:', '# Signed-By:'), SOURCE+'Trusted: yes\n',
                           SOURCE.replace('URIs: '+guard.MIRROR_URI, 'URIs: '+guard.MIRROR_URI+' https://evil.invalid/')):
                (parts/'ubuntu.sources').write_text(source)
                with self.subTest(source=source), self.assertRaises(ValueError):
                    guard.source_copy(etc, root/'target', ARCHIVE)

    def test_authentication_update_failure_stops_install(self):
        def runner(args, **kwargs):
            if args[:3] == ['apt-cache', 'policy', 'ffmpeg']:
                return SimpleNamespace(stdout='  Candidate: 7:6.1.1-3ubuntu5\n')
            if args[:2] == ['apt-cache', 'show']:
                return SimpleNamespace(stdout=METADATA)
            if '--simulate' in args:
                return SimpleNamespace(stdout='complete install plan')
            if args[-1] == 'update':
                raise subprocess.CalledProcessError(100, args, stderr='bad signature')
            self.fail('installation must not run after update authentication failure')
        with patch.object(guard.Path, 'read_text', return_value=ARCHIVE), \
                patch.object(guard, 'select', return_value=ARCHIVE), \
                patch.object(guard, 'source_copy', return_value=[]), \
                patch.object(guard.subprocess, 'run', side_effect=runner), \
                self.assertRaises(subprocess.CalledProcessError):
            guard.main()

    def test_install_failure_is_not_masked(self):
        calls = []
        def runner(args, **kwargs):
            calls.append(args)
            if args[:3] == ['apt-cache', 'policy', 'ffmpeg']:
                return SimpleNamespace(stdout='  Candidate: 7:6.1.1-3ubuntu5\n')
            if args[:2] == ['apt-cache', 'show']:
                return SimpleNamespace(stdout=METADATA)
            if '--simulate' in args:
                return SimpleNamespace(stdout='complete install plan')
            self.assertTrue(kwargs['check'])
            self.assertNotIn('timeout', kwargs)  # outer group deadline owns APT
            if args[-1] == 'update':
                return SimpleNamespace(returncode=0)
            if args[-3:] == ['install', '-y', 'ffmpeg']:
                raise subprocess.CalledProcessError(100, args, stderr='hash mismatch')
            self.fail('unexpected command')
        with patch.object(guard.Path, 'read_text', return_value=ARCHIVE), \
                patch.object(guard, 'select', return_value=ARCHIVE), \
                patch.object(guard, 'source_copy', return_value=[]), \
                patch.object(guard.subprocess, 'run', side_effect=runner), \
                self.assertRaises(subprocess.CalledProcessError):
            guard.main()
        self.assertEqual(sum(args[-3:] == ['install', '-y', 'ffmpeg'] and '--simulate' not in args for args in calls), 1)

    def test_short_or_wrong_range_probe_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            for length, total in ((123, 1900000), (guard.PROBE_BYTES, 1900001)):
                def fake(args, **kwargs):
                    write_probe_files(args, length, total)
                    return SimpleNamespace(returncode=0, stdout='206 1.0')
                with self.subTest(length=length, total=total), self.assertRaises(ValueError):
                    guard.probe(ARCHIVE, 'file', 1900000, root, fake)

    def test_real_runner_security_pocket_preserved(self):
        source = SOURCE.replace('http://security.ubuntu.com/ubuntu/', guard.MIRROR_URI)
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);etc=root/'etc';parts=etc/'sources.list.d';parts.mkdir(parents=True)
            (parts/'ubuntu.sources').write_text(source)
            target=root/'task';target.mkdir()
            guard.source_copy(etc, target, ARCHIVE)
            result=(target/'sources.list.d/ubuntu.sources').read_text()
            self.assertEqual(result, source.replace(guard.MIRROR_URI, ARCHIVE))
            self.assertEqual(result.count('URIs: '+ARCHIVE), 2)
            self.assertIn('Suites: noble-security', result)
            self.assertEqual(result.count('Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg'), 2)

class SnapshotFallbackTests(unittest.TestCase):
    version = '7:6.1.1-3ubuntu5'
    plan = f'Inst ffmpeg ({version} Ubuntu:24.04/noble [amd64])\n'

    def test_plan_checks_ffmpeg_version_independently_of_last_dependency(self):
        dep = 'Inst libexample (9.2 Ubuntu:24.04/noble [amd64])\n'
        self.assertEqual(guard.planned_packages(self.plan + dep, self.version),
                         {'ffmpeg': self.version, 'libexample': '9.2'})
        wrong = self.plan.replace(self.version, '9.2')
        with self.assertRaisesRegex(ValueError, 'expected exact FFmpeg'):
            guard.planned_packages(wrong + dep, self.version)

    def test_main_dispatches_only_canonical_double_timeout(self):
        def runner(args, **kwargs):
            if args[:3] == ['apt-cache', 'policy', 'ffmpeg']:
                return SimpleNamespace(stdout=f'  Candidate: {self.version}\n')
            if args[:2] == ['apt-cache', 'show']:
                return SimpleNamespace(stdout=METADATA)
            if '--simulate' in args:
                return SimpleNamespace(stdout=self.plan)
            self.fail(f'unexpected process {args[0]}')
        for exc, expect_fallback in ((guard._CanonicalTimeout('double timeout'), True),
                                     (RuntimeError('TLS error'), False)):
            with self.subTest(exc=exc), patch.object(guard.Path, 'read_text', return_value=ARCHIVE), \
                    patch.object(guard, 'select', side_effect=exc), \
                    patch.object(guard, 'install_snapshot') as fallback, \
                    patch.object(guard.subprocess, 'run', side_effect=runner):
                if expect_fallback:
                    guard.main()
                    fallback.assert_called_once()
                    self.assertEqual(fallback.call_args.args[1], self.version)
                else:
                    with self.assertRaises(RuntimeError):
                        guard.main()
                    fallback.assert_not_called()

    def test_snapshot_uses_same_signed_identity_and_never_installs_on_mismatch(self):
        for failure in (None, 'signature', 'source', 'version', 'live-version', 'hash', 'removal'):
            with self.subTest(failure=failure), tempfile.TemporaryDirectory() as tmp:
                uri = None
                calls = []
                def create(root, target):
                    nonlocal uri
                    if target is None:
                        return ['-o', 'Live=yes']
                    uri = target
                    return ['-o', 'Snapshot=yes']

                def apt(args, collect=False):
                    calls.append(args)
                    snap = 'Snapshot=yes' in args
                    if args[-1] == 'update':
                        self.assertTrue(snap or 'Live=yes' in args)
                        if failure == 'signature' and snap:
                            raise subprocess.CalledProcessError(100, args)
                    elif 'policy' in args:
                        self.assertTrue(snap or 'Live=yes' in args)
                        effective = uri if snap and failure != 'source' else ARCHIVE
                        mismatch = (snap and failure == 'version') or (not snap and failure == 'live-version')
                        v = '7:6.1.2-1' if mismatch else self.version
                        return f'  Candidate: {v}\n 500 {effective.rstrip("/")} noble/universe amd64 Packages\n'
                    elif '--simulate' in args:
                        return self.plan + ('Remv unrelated [2]\n' if failure == 'removal' and snap else '')
                    elif 'show' in args:
                        return METADATA.replace('a' * 64, 'b' * 64) if (failure == 'hash' and snap) else METADATA
                    elif 'install' in args:
                        self.assertIsNone(failure)
                        self.assertTrue(snap and '--no-remove' in args)
                        self.assertEqual(args[-1], f'ffmpeg={self.version}')
                    else:
                        self.fail(args)

                with patch.object(guard, 'snapshot_sources', side_effect=create), \
                        patch.object(guard.os, 'geteuid', return_value=0):
                    if failure:
                        with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                            guard.install_snapshot(Path(tmp), self.version, apt)
                    else:
                        guard.install_snapshot(Path(tmp), self.version, apt)
                self.assertEqual(sum('--no-remove' in args for args in calls), int(failure is None))

    def test_snapshot_source_keeps_all_pockets_and_cannot_disable_verification(self):
        for source, valid in ((SOURCE, True),
                              (SOURCE.replace('noble-security', 'noble'), False),
                              (SOURCE + 'Trusted: yes\n', False)):
            with self.subTest(valid=valid), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                parts = root / 'etc' / 'sources.list.d'
                parts.mkdir(parents=True)
                src = parts / 'ubuntu.sources'
                src.write_text(source)
                (parts / 'unrelated.list').write_text('deb https://example.invalid/ubuntu unrelated main\n')
                target = root / 'target'
                if not valid:
                    with self.assertRaises(ValueError):
                        guard.snapshot_sources(target, 'https://snapshot.ubuntu.com/ubuntu/test/', root / 'etc')
                    continue
                opts = guard.snapshot_sources(target, 'https://snapshot.ubuntu.com/ubuntu/test/', root / 'etc')
                contents = (target / 'ubuntu.sources').read_text()
                self.assertEqual(contents.count('URIs: https://snapshot.ubuntu.com/ubuntu/test/'), 2)
                self.assertIn('Suites: noble-security', contents)
                self.assertEqual(opts[::2], ['-o'] * (len(opts) // 2))
                self.assertIn('Acquire::Check-Date=true', opts[1::2])
                self.assertIn('Acquire::Check-Valid-Until=true', opts[1::2])
                self.assertIn('APT::Get::AllowUnauthenticated=false', opts)
                self.assertIn('Dir::Etc::sourceparts=-', opts)
                self.assertFalse((target / 'unrelated.list').exists())
                live = root / 'live'
                guard.snapshot_sources(live, None, root / 'etc')
                self.assertIn(guard.MIRROR_URI, (live / 'ubuntu.sources').read_text())
                self.assertFalse((live / 'unrelated.list').exists())
                self.assertEqual(src.read_text(), source)
