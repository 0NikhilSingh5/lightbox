// Finds cards, cameras, USB drives and phones, and copies files off phones.
//
// Cards and cameras that mount as a drive letter are plain folders. Phones (iPhone, Android)
// connect over MTP and have no drive letter, so they go through the Windows Shell, the same
// layer Explorer uses for "This PC > Apple iPhone".
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

function runPs(script, onLine) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
  let buf = '';
  let err = '';
  ps.stdout.setEncoding('utf8');
  ps.stdout.on('data', d => {
    buf += d;
    let n;
    while ((n = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, n).trim();
      buf = buf.slice(n + 1);
      if (line) onLine(line);
    }
  });
  ps.stderr.on('data', d => { err += d; });
  const done = new Promise((resolve, reject) => {
    ps.on('error', reject);
    ps.on('close', code => {
      if (buf.trim()) onLine(buf.trim());
      if (code === 0) return resolve();
      // PowerShell reports errors as CLIXML. Pull out the first message.
      const m = /<S S="Error">(.*?)<\/S>/.exec(err);
      const msg = m ? m[1].replace(/_x000D__x000A_/g, ' ').replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').trim() : err.trim().split('\n').pop();
      reject(new Error(msg || 'PowerShell exited with ' + code));
    });
  });
  return { ps, done };
}

const WATCH = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject Shell.Application
$last = ''
while ($true) {
  $out = @()
  foreach ($d in Get-CimInstance Win32_LogicalDisk) {
    if (-not $d.Size) { continue }
    $root = $d.DeviceID + '\'
    $dcim = Test-Path -LiteralPath ($root + 'DCIM')
    if ($d.DriveType -eq 2 -or $dcim) {
      $name = if ($d.VolumeName) { $d.VolumeName } elseif ($d.DriveType -eq 2) { 'USB Drive' } else { 'Local Disk' }
      $out += [pscustomobject]@{ kind = 'drive'; id = $d.DeviceID; name = $name; path = $root; dcim = $dcim; letter = $d.DeviceID }
    }
  }
  foreach ($i in $shell.Namespace(17).Items()) {
    if (-not $i.IsFileSystem -and $i.IsFolder) {
      $out += [pscustomobject]@{ kind = 'phone'; id = $i.Path; name = $i.Name; path = $i.Path }
    }
  }
  $j = ConvertTo-Json -Compress -InputObject @($out)
  if ($j -ne $last) { [Console]::Out.WriteLine($j); [Console]::Out.Flush(); $last = $j }
  Start-Sleep -Seconds 2
}
`;

// Shared PowerShell helpers for walking a phone. Names come from System.FileName because
// FolderItem.Name hides extensions when Explorer is set to hide them.
const MTP_LIB = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject Shell.Application
function Get-Device($id, $name) {
  foreach ($i in $shell.Namespace(17).Items()) { if ($i.Path -eq $id) { return $i.GetFolder } }
  foreach ($i in $shell.Namespace(17).Items()) { if ($i.Name -eq $name -and -not $i.IsFileSystem) { return $i.GetFolder } }
  throw "The phone isn't connected any more."
}
function Get-FileName($item) {
  $n = $item.ExtendedProperty('System.FileName')
  if ($n) { return [string]$n } else { return [string]$item.Name }
}
`;

const MEDIA_RE = '\\.(jpe?g|png|gif|webp|heic|heif|avif|dng|tiff?|mp4|mov|m4v|3gp)$';

function listPhone(device) {
  const script = MTP_LIB + String.raw`
$dev = Get-Device ${psq(device.id)} ${psq(device.name)}
$out = New-Object System.Collections.ArrayList
function Walk($folder, [string[]]$trail, [int]$depth) {
  if ($depth -gt 6) { return }
  foreach ($it in $folder.Items()) {
    $n = Get-FileName $it
    if ($it.IsFolder) { Walk $it.GetFolder ($trail + $n) ($depth + 1) }
    elseif ($n -match '${MEDIA_RE}') {
      $m = $it.ExtendedProperty('System.DateModified')
      $ms = if ($m) { [long](([DateTime]$m).ToUniversalTime() - [DateTime]'1970-01-01').TotalMilliseconds } else { 0 }
      [void]$out.Add([pscustomobject]@{ name = $n; size = [long]$it.ExtendedProperty('System.Size'); mtime = $ms; trail = @($trail); spath = [string]$it.Path })
    }
  }
}
# Each storage (Internal Storage, SD card) has a DCIM folder with the camera roll.
foreach ($storage in $dev.Items()) {
  if (-not $storage.IsFolder) { continue }
  $sn = Get-FileName $storage
  foreach ($top in $storage.GetFolder.Items()) {
    $tn = Get-FileName $top
    if ($top.IsFolder -and ($tn -eq 'DCIM' -or $tn -eq 'Pictures' -or $tn -eq 'Movies')) { Walk $top.GetFolder @($sn, $tn) 0 }
  }
}
ConvertTo-Json -Compress -Depth 4 -InputObject @($out)
`;
  let json = '';
  const { done } = runPs(script, l => { json += l; });
  return done.then(() => JSON.parse(json || '[]'));
}

// Copies chosen files off a phone into `dest`, one at a time. Shell copies are asynchronous,
// so each one is waited on until the file is complete on disk.
function copyFromPhone(device, files, dest, onProgress, signal) {
  fs.mkdirSync(dest, { recursive: true });
  const list = files.map(f => ({ name: f.name, size: f.size, trail: f.trail }));
  const listFile = path.join(dest, '..', 'phone-list-' + Date.now() + '.json');
  fs.writeFileSync(listFile, JSON.stringify(list));
  const script = MTP_LIB + String.raw`
$dev = Get-Device ${psq(device.id)} ${psq(device.name)}
$files = Get-Content -Raw -Encoding UTF8 -LiteralPath ${psq(listFile)} | ConvertFrom-Json
$destDir = ${psq(dest)}
$dest = $shell.Namespace($destDir)
$folders = @{}
function Get-Folder([string[]]$trail) {
  $key = $trail -join '/'
  if ($folders.ContainsKey($key)) { return $folders[$key] }
  $f = $dev
  foreach ($part in $trail) {
    $next = $null
    foreach ($it in $f.Items()) { if ($it.IsFolder -and (Get-FileName $it) -eq $part) { $next = $it.GetFolder; break } }
    if (-not $next) { return $null }
    $f = $next
  }
  $folders[$key] = $f
  return $f
}
$i = 0
foreach ($file in $files) {
  $i++
  $ok = $false
  $folder = Get-Folder $file.trail
  if ($folder) {
    $item = $null
    foreach ($it in $folder.Items()) { if ((Get-FileName $it) -eq $file.name) { $item = $it; break } }
    if ($item) {
      $target = Join-Path $destDir $file.name
      $dest.CopyHere($item, 4 + 16 + 512 + 1024)
      $deadline = (Get-Date).AddSeconds([Math]::Max(60, $file.size / 2MB))
      while ((Get-Date) -lt $deadline) {
        if ((Test-Path -LiteralPath $target) -and ((Get-Item -LiteralPath $target).Length -ge $file.size)) {
          Start-Sleep -Milliseconds 150
          try { $s = [IO.File]::Open($target, 'Open', 'Read', 'None'); $s.Close(); $ok = $true; break } catch { }
        }
        Start-Sleep -Milliseconds 100
      }
    }
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ i = $i; name = $file.name; ok = $ok }))
  [Console]::Out.Flush()
}
`;
  const { ps, done } = runPs(script, line => { try { onProgress(JSON.parse(line)); } catch { } });
  signal?.addEventListener('abort', () => ps.kill());
  return done.finally(() => fs.rmSync(listFile, { force: true }));
}

function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

class DeviceWatcher extends EventEmitter {
  constructor() { super(); this.devices = []; this.retry = 5000; }
  start() {
    if (this.proc) return;
    const began = Date.now();
    const { ps, done } = runPs(WATCH, line => {
      try { this.devices = JSON.parse(line) || []; this.emit('change', this.devices); } catch { }
    });
    this.proc = ps;
    done.catch(() => {}).finally(() => {
      if (this.proc !== ps) return;
      this.proc = null;
      // If PowerShell keeps failing (blocked by policy, broken COM), wait longer each time, up
      // to 10 minutes, instead of starting it every 5 seconds forever.
      this.retry = Date.now() - began > 60000 ? 5000 : Math.min(this.retry * 2, 600000);
      if (!this.stopped) setTimeout(() => this.start(), this.retry);
    });
  }
  stop() { this.stopped = true; this.proc?.kill(); this.proc = null; }
}

module.exports = { DeviceWatcher, listPhone, copyFromPhone };
