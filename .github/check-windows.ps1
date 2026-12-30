# Run after installer signature checks, outside the signing step, on a disposable hosted worker.
param([Parameter(Mandatory)][string]$ReleaseDir)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_ACTIONS -ne 'true' -or $env:GITHUB_REPOSITORY_ID -ne '846051536' -or
    $env:RUNNER_ARCH -ne 'X64' -or $env:WINDOWS_CERTIFICATE -or $env:WINDOWS_CERTIFICATE_PASSWORD) {
    throw 'Expected a disposable GitHub Windows x64 worker with no signing inputs'
}
$msi = @(Get-ChildItem -LiteralPath (Join-Path $ReleaseDir 'bundle/msi') -File -Filter '*.msi')
if ($msi.Count -ne 1 -or $msi[0].Name.Replace(' ', '.') -ne 'Keeper.Desktop_0.2.7_x64_en-US.msi') {
    throw 'Expected one 0.2.7 MSI'
}
function Assert-DesktopSignature([string]$Path) {
    $sig = Get-AuthenticodeSignature -LiteralPath $Path
    $signer = $sig.SignerCertificate
    if (!$signer -or !$sig.TimeStamperCertificate -or $sig.Status -notin @('Valid','NotTrusted','UnknownError') -or
        $signer.Thumbprint -ne 'C65BED6047BF3E1B42777C049CBC921F88E1B167' -or
        [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($signer.RawData)) -ne '76ee0701a4dc2b92496c287241db14673bd2f8cbc4ad17fb2242372d463fdb70') {
        throw 'Desktop signer or timestamp differs from the previously verified package'
    }
}
# The exact MSI must already have passed the preceding disposable signer verification.
Assert-DesktopSignature $msi[0].FullName
$proof = Get-Content -Raw -LiteralPath (Join-Path $env:RUNNER_TEMP 'keeper-v027-windows-signatures.json') | ConvertFrom-Json -AsHashtable
$row = $proof[$msi[0].Name.Replace(' ', '.')]
if ($row.verification -ne 'valid' -or $row.root_store_restored -ne $true -or
    $row.asset_sha256 -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $msi[0].FullName).Hash) {
    throw 'MSI verification receipt mismatch'
}
$nonce = [guid]::NewGuid().ToString('N')
$work = Join-Path $env:RUNNER_TEMP "keeper-ui-$nonce"
$rule = "keeper-ui-$nonce"
$null = New-Item -ItemType Directory -Path $work
$blocked = $false
$app = $null

# Read booleans only, never the QR value or any page logs. Each invocation closes its own socket.
$probe = @'
import { setTimeout as sleep } from 'node:timers/promises';
const [port, mode] = process.argv.slice(2);
const origin = '127.0.0.1:' + port;
const deadline = Date.now() + (mode === 'offline' ? 92000 : 50000);
let step = 'WebView2 startup';
const abort = () => { console.error('Desktop UI check failed at ' + mode + '/' + step); process.exit(1); };
setTimeout(abort, deadline - Date.now()).unref();
try {
  let page;
  while (!page) {
    if (Date.now() >= deadline) abort();
    try {
      const r = await fetch('http://' + origin + '/json/list', { signal: AbortSignal.timeout(1500), redirect: 'error' });
      const items = await r.json();
      page = items.find(t => t.type === 'page' && /^https?:\/\/tauri\.localhost(?:\/|$)/.test(t.url));
    } catch {}
    if (!page) await sleep(250);
  }
  const url = new URL(page.webSocketDebuggerUrl);
  if (url.protocol !== 'ws:' || url.host !== origin || !url.pathname.startsWith('/devtools/page/')) abort();
  const socket = new WebSocket(url);
  socket.onerror = abort;
  await new Promise(resolve => { socket.onopen = resolve; });
  let id = 0;
  function check(expression) {
    return new Promise(resolve => {
      socket.onmessage = event => {
        const msg = JSON.parse(event.data);
        if (msg.id !== id) return;
        if (msg.error || msg.result.exceptionDetails || msg.result.result.type !== 'boolean') abort();
        resolve(msg.result.result.value);
      };
      socket.send(JSON.stringify({ id: ++id, method: 'Runtime.evaluate', params: {
        returnByValue: true, expression: '(() => { const button = (name) => Array.from(document.querySelectorAll("button")).find(b => b.textContent.trim() === name && !b.disabled && b.getClientRects().length); const loader = document.querySelector("img[alt^=Connecting]"); return Boolean(' + expression + '); })()'
      }}));
    });
  }
  async function waitFor(label, predicate, unexpected = null) {
    step = label;
    while (!(await check(predicate))) {
      if (unexpected && await check(unexpected)) {
        step += ': unexpected UI state';
        abort();
      }
      await sleep(200);
    }
  }
  async function click(name) {
    step = 'click ' + name;
    if (!(await check('button("' + name + '") && (button("' + name + '").click(), true)'))) abort();
  }
  const failed = 'button("Try again") && !loader && !button("Get Started")';
  const connected = 'button("Get Started") && !loader && !button("Try again")';
  if (mode === 'offline') {
    await waitFor('offline error without loader', failed, connected);
    await waitFor('version and help text', 'document.querySelector("[role=alert]")?.textContent.includes("0.2.7") && document.querySelector("[role=alert]")?.textContent.includes("try another network")');
    await click('Try again');
    await sleep(350);
    await waitFor('repeat offline error', failed, connected);
  } else {
    if (mode === 'recover') {
      await waitFor('retry available', failed);
      await click('Try again');
      await sleep(350);
    }
    await waitFor('connected (unexpected state means a connection alert)', connected, failed);
    if (mode === 'recover') {
      await click('Get Started');
      await waitFor('QR screen', 'location.pathname === "/connect" && document.querySelector("canvas") && document.querySelector("img[alt*=Regenerate]")', 'button("Try again")');
    }
  }
  socket.close();
  console.log('Desktop UI passed: ' + mode);
} catch { abort(); }
'@

function Start-DesktopTest([string]$Profile) {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { $script:port = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
    $launch = [Diagnostics.ProcessStartInfo]::new($exe.FullName)
    $launch.WorkingDirectory = $exe.DirectoryName
    $launch.UseShellExecute = $false
    $launch.RedirectStandardOutput = $true
    $launch.RedirectStandardError = $true
    $launch.Environment['WEBVIEW2_USER_DATA_FOLDER'] = (Join-Path $work $Profile)
    $launch.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$script:port"
    $script:app = [Diagnostics.Process]::Start($launch)
    $until = [DateTime]::UtcNow.AddSeconds(25)
    do {
        if ($script:app.HasExited) { throw 'Desktop exited before the WebView appeared' }
        $listening = @(Get-NetTCPConnection -LocalPort $script:port -State Listen -ErrorAction SilentlyContinue)
        if ($listening.Count) {
            foreach ($endpoint in $listening) {
                if ($endpoint.LocalAddress -notin @('127.0.0.1','::1')) { throw 'Non-local WebView listener' }
                $child = Get-CimInstance Win32_Process -Filter "ProcessId=$($endpoint.OwningProcess)"
                if ($child.Name -ne 'msedgewebview2.exe' -or $child.ParentProcessId -ne $script:app.Id) {
                    throw 'Listener does not belong to the isolated Desktop WebView'
                }
            }
            return
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $until)
    throw 'WebView2 listener unavailable'
}
function Test-DesktopUI([string]$Mode) {
    if ($script:app.HasExited) { throw 'Desktop process unavailable' }
    $probe | node --input-type=module - $script:port $Mode
    if ($LASTEXITCODE -ne 0 -or $script:app.HasExited) { throw "Desktop UI check failed during $Mode" }
}
function Stop-DesktopTest {
    if ($null -ne $script:app) {
        if (!$script:app.HasExited) { $script:app.Kill($true) }
        if (!$script:app.WaitForExit(8000)) { throw 'Desktop did not stop' }
        $script:app.Dispose()
        $script:app = $null
    }
}
function Write-TransportStatus {
    # A direct system TLS observation only. Do not read any payload or emit headers, URLs, or exceptions.
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $handler.UseProxy = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(8)
    $reply = $null
    $tls = $false
    $ok = $false
    $auth = $false
    try {
        $reply = $client.GetAsync('https://channel.bitcoinkeeper.app/socket.io/?EIO=4&transport=polling', [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
        $tls = $true
        $ok = $reply.IsSuccessStatusCode
    } catch {
        $auth = $_.Exception.GetBaseException() -is [Security.Authentication.AuthenticationException]
    } finally {
        if ($null -ne $reply) { $reply.Dispose() }
        $client.Dispose()
    }
    Write-Host "System diagnostic TLS=$tls HTTPS_OK=$ok TLSAuthenticationError=$auth"
}
function Assert-RuleRemoved {
    foreach ($store in @('PersistentStore','ActiveStore')) {
        if (@(Get-NetFirewallRule -PolicyStore $store -ErrorAction Stop | Where-Object Name -eq $rule).Count) {
            throw 'Test rule still present'
        }
    }
}
function Restore-DesktopAccess {
    if (!$script:blocked) { return }
    $installed = @(Get-NetFirewallRule -Name $rule -ErrorAction SilentlyContinue)
    if ($installed.Count) { Remove-NetFirewallRule -Name $rule }
    Assert-RuleRemoved
    $script:blocked = $false
}
try {
    $dest = Join-Path $work 'image'
    $arguments = '/a "{0}" /qn /norestart TARGETDIR="{1}"' -f $msi[0].FullName,$dest
    $extract = Start-Process -FilePath "$env:SystemRoot\System32\msiexec.exe" -ArgumentList $arguments -PassThru
    if (!$extract.WaitForExit(45000)) { $extract.Kill($true); throw 'MSI extraction timeout' }
    if ($extract.ExitCode -ne 0) { throw "MSI extraction failed ($($extract.ExitCode))" }
    $matchesExe = @(Get-ChildItem -LiteralPath $dest -File -Recurse | Where-Object Name -in @('Keeper Desktop.exe','keeper-desktop.exe'))
    if ($matchesExe.Count -ne 1) { throw 'Expected exactly one Desktop application in the MSI' }
    $exe = $matchesExe[0]
    Assert-DesktopSignature $exe.FullName
    Start-DesktopTest 'normal'
    try { Test-DesktopUI 'normal' } finally { Write-TransportStatus }
    Stop-DesktopTest
    $blocked = $true
    $null = New-NetFirewallRule -Name $rule -DisplayName $rule -Direction Outbound -Profile Any -Action Block -Enabled True -Program $exe.FullName
    $active = @(Get-NetFirewallRule -Name $rule -PolicyStore ActiveStore -ErrorAction Stop)
    if ($active.Count -ne 1 -or $active[0].Action -ne 'Block' -or $active[0].Direction -ne 'Outbound' -or
        [string]$active[0].Enabled -ne 'True') { throw 'Offline test rule is inactive' }
    $apps = @($active[0] | Get-NetFirewallApplicationFilter -ErrorAction Stop)
    if ($apps.Count -ne 1 -or [Environment]::ExpandEnvironmentVariables($apps[0].Program) -ne $exe.FullName) {
        throw 'Offline rule does not select the extracted app'
    }
    Write-Host 'Application outbound block active=True'
    Start-DesktopTest 'retry'
    Test-DesktopUI 'offline'
    Restore-DesktopAccess
    Start-Sleep -Seconds 6
    Assert-RuleRemoved
    Write-Host 'Application outbound block removed=True'
    try { Test-DesktopUI 'recover' } finally { Write-TransportStatus }
    Stop-DesktopTest
} finally {
    try { Restore-DesktopAccess } finally {
        try { Stop-DesktopTest } finally {
            for ($i = 0; $i -lt 10; ++$i) {
                try { Remove-Item -LiteralPath $work -Recurse -Force; break }
                catch { if ($i -eq 9) { throw 'Temporary UI profile cleanup failed' }; Start-Sleep -Milliseconds 400 }
            }
        }
    }
}
