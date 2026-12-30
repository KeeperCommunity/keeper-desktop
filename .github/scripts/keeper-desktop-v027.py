"""Verify the release source and encrypt approved build-only assets for review."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

REPO = 'KeeperCommunity/keeper-desktop'
REPO_ID = '846051536'
BUILD_TAG = 'keeper-desktop-build-v0.2.7-native-mac15-20261230'
RELEASE_TAG = 'keeper-desktop-v0.2.7'
SOURCE = '5436326709c41754a1810407d12826fa5d86abfd'
TREE = 'd87903a61f6b997d1360dede06a4b074ff78ef32'
WORKFLOW = '.github/workflows/keeper-desktop-v027-signed-staging.yml'
HELPER = '.github/scripts/keeper-desktop-v027.py'
PUBLIC_CERT = '.github/desktop-v027-transport-public.pem'
NATIVE_HELPER = '.github/desktop-v027-native-trust.cjs'
PINS = {
    'macos-arm64': ('macOS', 'ARM64', 'aarch64-apple-darwin'),
    'macos-x64': ('macOS', 'X64', 'x86_64-apple-darwin'),
    'windows-x64': ('Windows', 'X64', 'x86_64-pc-windows-msvc'),
    'linux-x64': ('Linux', 'X64', 'x86_64-unknown-linux-gnu'),
}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def digest_stream(stream):
    sha = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 ** 2), b''):
        sha.update(block)
    return sha.hexdigest()


def digest(path):
    with path.open('rb') as f:
        return digest_stream(f)


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], text=True, timeout=20).strip()


def context(platform):
    require(platform in PINS, 'unknown platform')
    os_name, arch, target = PINS[platform]
    env = os.environ
    require((env['GITHUB_REPOSITORY'], env['GITHUB_REPOSITORY_ID'], env['GITHUB_EVENT_NAME'], env['GITHUB_REF']) ==
            (REPO, REPO_ID, 'push', 'refs/tags/' + BUILD_TAG), 'wrong event, repository or staging ref')
    require((env['RUNNER_OS'], env['RUNNER_ARCH']) == (os_name, arch), 'wrong runner OS or architecture')
    require(env['GITHUB_RUN_ATTEMPT'] == '1' and re.fullmatch('[1-9][0-9]*', env['GITHUB_RUN_ID']),
            'unexpected workflow rerun or missing run identity')
    sha = env['GITHUB_SHA']
    require(re.fullmatch('[0-9a-f]{40}', sha), 'missing workflow commit')
    event = json.loads(Path(env['GITHUB_EVENT_PATH']).read_bytes())
    require(event.get('ref') == env['GITHUB_REF'] and event.get('after') == sha and
            event.get('before') == '0' * 40 and event.get('created') is True and
            event.get('deleted') is False and event.get('forced') is False, 'expected one new lightweight tag')
    workspace = Path(env['GITHUB_WORKSPACE']).resolve()
    temp = Path(env['RUNNER_TEMP']).resolve()
    return workspace, temp, target, sha


def source_binding(workspace, sha):
    require(git(workspace, 'rev-parse', 'HEAD') == sha and git(workspace, 'show', '-s', '--format=%P', sha) == SOURCE,
            'workflow commit does not have the exact reviewed source parent')
    require(git(workspace, 'rev-parse', SOURCE + '^{tree}') == TREE, 'application tree mismatch')
    names = git(workspace, 'diff', '--name-status', SOURCE, sha).splitlines()
    require(set(names) == {'A\t' + f for f in (WORKFLOW, HELPER, PUBLIC_CERT, NATIVE_HELPER, '.github/check-mac.py', '.github/check-windows.ps1')} and len(names) == 6,
            'workflow commit changed files outside the six approved orchestration additions')


def check_app(source):
    require(git(source, 'rev-parse', 'HEAD') == SOURCE and git(source, 'rev-parse', 'HEAD^{tree}') == TREE,
            'build checkout is not the exact reviewed source')
    pkg = json.loads((source / 'package.json').read_bytes())
    lock = json.loads((source / 'package-lock.json').read_bytes())
    cfg = json.loads((source / 'src-tauri/tauri.release.conf.json').read_bytes())
    require(pkg['version'] == lock['version'] == lock['packages']['']['version'] == cfg['package']['version'] == '0.2.7'
            and cfg['tauri']['bundle']['identifier'] == 'com.keeper.desktop', 'release identity mismatch')
    require(lock['packages']['node_modules/@tauri-apps/cli']['version'] == '1.6.0', 'Tauri CLI lock mismatch')
    for name in ('package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock',
                 'src-tauri/tauri.conf.json', 'src-tauri/tauri.release.conf.json'):
        require(not git(source, 'diff', '--name-only', 'HEAD', '--', name), 'tracked version or lock changed')
    tracked = git(source, 'diff', '--name-only', 'HEAD', '--').splitlines()
    require(all(name.startswith('src-tauri/icons/') for name in tracked),
            'build changed tracked application files outside generated release icons')


def prepare(platform):
    workspace, temp, target, sha = context(platform)
    source_binding(workspace, sha)
    source = temp / 'keeper-v027-source'
    require(not source.exists() and not source.is_symlink(), 'build checkout already exists')
    git(workspace, 'worktree', 'add', '--detach', str(source), SOURCE)
    check_app(source)
    require(not git(source, 'status', '--porcelain'), 'initial source checkout is dirty')
    with tempfile.TemporaryDirectory(dir=temp, prefix='keeper-transport-check-') as directory:
        fixture = Path(directory) / 'public-check.txt'
        fixture.write_bytes(b'Keeper Desktop public transport preflight\n')
        encrypt(workspace, sha, temp, fixture, Path(directory) / 'public-check.cms')
    print(f'Verified application {SOURCE}, isolated orchestration {sha}, and exact Git-blob public CMS transport for {target}')


def assets_for(platform):
    if platform in {'macos-arm64', 'macos-x64'}:
        arch = 'aarch64' if platform == 'macos-arm64' else 'x64'
        return {('dmg', '.dmg'): f'Keeper.Desktop_0.2.7_{arch}.dmg',
                ('macos', '.app.tar.gz'): f'Keeper.Desktop_{arch}.app.tar.gz'}
    if platform == 'windows-x64':
        return {('nsis', '.exe'): 'Keeper.Desktop_0.2.7_x64-setup.exe',
                ('msi', '.msi'): 'Keeper.Desktop_0.2.7_x64_en-US.msi'}
    return {('rpm', '.rpm'): 'keeper-desktop-0.2.7-1.x86_64.rpm',
            ('appimage', '.AppImage'): 'keeper-desktop_0.2.7_amd64.AppImage',
            ('deb', '.deb'): 'keeper-desktop_0.2.7_amd64.deb'}


def normalized(name):
    return name.replace(' ', '.')


def regular_asset(path):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and 0 < st.st_size < 1024 ** 3,
            'installer is not a bounded regular file')
    return st.st_size


def pick(bundle, platform):
    selected = {}
    for (folder, extension), name in assets_for(platform).items():
        root = bundle / folder
        require(root.is_dir() and not root.is_symlink() and root.resolve() == root, 'unexpected bundle directory')
        found = [p for p in root.iterdir() if p.name.endswith(extension)]
        require(len(found) == 1 and normalized(found[0].name) == name, 'unexpected installer name or count')
        regular_asset(found[0])
        selected[name] = found[0]
    return selected


def make_app_tar(bundle, platform, temp):
    macos = bundle / 'macos'
    app = macos / 'Keeper Desktop.app'
    require(app.is_dir() and not app.is_symlink(), 'verified app bundle is missing')
    arch = 'aarch64' if platform == 'macos-arm64' else 'x64'
    name = f'Keeper.Desktop_{arch}.app.tar.gz'
    output = macos / name
    require(not output.exists() and not output.is_symlink(), 'unexpected pre-existing app archive')
    subprocess.run(['tar', '-czf', str(output), '-C', str(macos), app.name], check=True, timeout=80)
    with tempfile.TemporaryDirectory(dir=temp, prefix='keeper-app-check-') as directory:
        extracted = Path(directory) / app.name
        subprocess.run(['tar', '-xzf', str(output), '-C', directory], check=True, timeout=80)
        subprocess.run(['codesign', '--verify', '--deep', '--strict', str(extracted)], check=True, timeout=30)
        subprocess.run(['xcrun', 'stapler', 'validate', str(extracted)], check=True, timeout=60)


def encrypt(workspace, sha, temp, source, destination):
    cert_sha = os.environ['TRANSPORT_CERT_SHA256']
    # Git for Windows may check out PEM with CRLF. Read the exact committed bytes.
    cert_bytes = subprocess.check_output(['git', '-C', str(workspace), 'show', f'{sha}:{PUBLIC_CERT}'], timeout=20)
    require(re.fullmatch('[0-9a-f]{64}', cert_sha) and hashlib.sha256(cert_bytes).hexdigest() == cert_sha,
            'public transport certificate pin mismatch')
    openssl = os.environ['KEEPER_OPENSSL'] if os.name == 'nt' else shutil.which('openssl')
    require(openssl, 'standard runner OpenSSL missing')
    version = subprocess.check_output([openssl, 'version'], timeout=20)
    require(version.startswith(b'OpenSSL 3.'), 'standard runner OpenSSL 3 required')
    require(0 < source.stat().st_size <= 512 * 1024 ** 2, 'plaintext transport payload exceeds size bound')
    require(not destination.exists() and not destination.is_symlink(), 'transport destination already exists')
    with tempfile.TemporaryDirectory(dir=temp, prefix='keeper-cms-public-') as home:
        cert = Path(home) / 'transport-public.pem'
        cert.write_bytes(cert_bytes)
        result = subprocess.run([openssl, 'cms', '-encrypt', '-aes-256-gcm', '-binary',
                                 '-in', str(source), '-outform', 'DER', '-out', str(destination), '-recip', str(cert),
                                 '-keyopt', 'rsa_padding_mode:oaep', '-keyopt', 'rsa_oaep_md:sha256',
                                 '-keyopt', 'rsa_mgf1_md:sha256'], capture_output=True, timeout=180)
        if result.returncode:
            codes = ','.join(code.decode('ascii') for code in re.findall(rb'error:([0-9A-Fa-f]{8,16}):', result.stderr)[:4])
            raise RuntimeError(f'OpenSSL CMS encryption failed (exit {result.returncode}, error codes {codes or "none"})')
    require(destination.is_file() and not destination.is_symlink() and
            source.stat().st_size < destination.stat().st_size < source.stat().st_size + 4096,
            'encrypted CMS artifact has invalid output size')


def package(platform):
    workspace, temp, target, sha = context(platform)
    source_binding(workspace, sha)
    source = temp / 'keeper-v027-source'
    check_app(source)
    bundle = (source / 'src-tauri/target' / target / 'release/bundle').resolve()
    require(bundle.is_relative_to(source), 'bundle root escaped build checkout')
    checks = {'source_tree': 'verified', 'channel_protocol': 'passed', 'transport_source': 'passed',
              'native_transport': ('linux_loopback_process_ca_override_passed' if platform == 'linux-x64'
                                   else 'hosted_os_added_root_exclusion_passed_and_root_removed' if platform == 'windows-x64'
                                   else 'hosted_disposable_native_test_passed_in_separate_job')}
    if platform.startswith('macos-'):
        require(os.environ.get('NATIVE_GATE') == 'passed', 'matching secret-free native job did not pass')
        make_app_tar(bundle, platform, temp)
        checks.update(macos_developer_id='verified', macos_app_signature_gatekeeper_ticket='verified',
                      macos_dmg_signature_notarization_ticket_gatekeeper='verified', macos_native_arch='verified')
    elif platform == 'windows-x64':
        signing = json.loads((temp / 'keeper-v027-windows-signatures.json').read_bytes())
        require(set(signing) == set(assets_for(platform).values()) and all(
            row['thumbprint'] == 'C65BED6047BF3E1B42777C049CBC921F88E1B167' and row['timestamp'] is True and
            row['verification'] == 'valid' and row['root_store_restored'] is True and
            row['trust_scope'] == 'disposable_exact_historical_leaf_only' and
            row['anchor_der_sha256'] == '76ee0701a4dc2b92496c287241db14673bd2f8cbc4ad17fb2242372d463fdb70' for row in signing.values()),
            'Windows Authenticode parity evidence missing')
        checks['windows_authenticode'] = signing
    selected = pick(bundle, platform)
    entries = [{'name': name, 'bytes': regular_asset(path), 'sha256': digest(path)}
               for name, path in sorted(selected.items())]
    if platform == 'windows-x64':
        require(all(signing[row['name']]['asset_sha256'] == row['sha256'] for row in entries),
                'Windows artifact changed after signature verification')
    manifest = {'schema': 1, 'release_tag': RELEASE_TAG, 'build_tag': BUILD_TAG, 'source_sha': SOURCE,
                'source_tree': TREE, 'workflow_sha': sha, 'run_id': int(os.environ['GITHUB_RUN_ID']),
                'run_attempt': 1, 'platform': platform, 'target': target, 'assets': entries, 'checks': checks,
                'pending': ['interactive_owner_pairing_post_live']}
    name = RELEASE_TAG + '-' + platform
    out = temp / 'keeper-v027-encrypted'
    out.mkdir(mode=0o700)
    encrypted = out / (name + '.zip.cms')
    with tempfile.TemporaryDirectory(dir=temp, prefix='keeper-v027-package-') as directory:
        zip_path = Path(directory) / (name + '.zip')
        with zipfile.ZipFile(zip_path, 'x', compression=zipfile.ZIP_STORED) as z:
            for asset, path in sorted(selected.items()):
                z.write(path, arcname=asset)
            z.writestr('BUILD-MANIFEST.json', json.dumps(manifest, sort_keys=True, indent=2) + '\n')
        with zipfile.ZipFile(zip_path) as z:
            require(set(z.namelist()) == set(selected) | {'BUILD-MANIFEST.json'} and
                    len(z.namelist()) == len(selected) + 1, 'unexpected encrypted archive member set')
            for row in entries:
                with z.open(row['name']) as f:
                    require(digest_stream(f) == row['sha256'], 'zip member hash mismatch')
        encrypt(workspace, sha, temp, zip_path, encrypted)
    print(f'Encrypted {platform}: {len(entries)} allowlisted assets and bound build manifest')


if __name__ == '__main__':
    require(len(sys.argv) == 3 and sys.argv[1] in {'prepare', 'package'}, 'expected prepare/package and platform')
    (prepare if sys.argv[1] == 'prepare' else package)(sys.argv[2])
