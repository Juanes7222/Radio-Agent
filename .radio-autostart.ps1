$ErrorActionPreference = 'Continue'
$repo = 'C:\Users\mmmca\Documents\GitHub\Radio-Agent'
$startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$lnk = Join-Path $startup 'start-invisible - Acceso directo.lnk'
$backupDir = Join-Path $repo 'daemon\autostart-backup'
$taskName = '\OBS-PLUGIN'

Write-Output '===== 1. HARDWARE / BATTERY ====='
$batt = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue)
$cs = Get-CimInstance Win32_ComputerSystem
Write-Output ('  PCSystemType=' + $cs.PCSystemType + ' (2=portatil, 1=escritorio)  batteries=' + $batt.Count)

Write-Output '===== 2. BACKUP + REMOVE STARTUP SHORTCUT ====='
if (Test-Path $lnk) {
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  $dest = Join-Path $backupDir 'start-invisible - Acceso directo.lnk'
  Copy-Item $lnk $dest -Force
  Write-Output ('  copied backup -> ' + $dest + ' (' + (Test-Path $dest) + ')')
  Remove-Item $lnk -Force
  Write-Output ('  removed: ' + (-not (Test-Path $lnk)))
} else {
  Write-Output '  shortcut not present (already removed)'
}
Write-Output '  remaining Startup entries:'
Get-ChildItem $startup -Force | ForEach-Object { Write-Output ('    ' + $_.Name) }

Write-Output '===== 3. TASK STILL REGISTERED ====='
$t = Get-ScheduledTask -TaskName 'OBS-PLUGIN' -ErrorAction SilentlyContinue
if ($t) {
  Write-Output ('  name=' + $t.TaskName + ' state=' + $t.State)
  Write-Output ('  action=' + $t.Actions.Execute + ' args=[' + $t.Actions.Arguments + ']')
  $s = $t.Settings
  Write-Output ('  IgnoreNew=' + ($s.MultipleInstances -eq 'IgnoreNew') + ' DisallowOnBatteries=' + $s.DisallowStartIfOnBatteries + ' StopOnBatteries=' + $s.StopIfGoingOnBatteries)
} else { Write-Output '  TASK MISSING' }

if ($batt.Count -gt 0 -and $t) {
  Write-Output '===== 3b. LAPTOP: allow start on battery ====='
  $xmlPath = Join-Path $env:TEMP 'obs-plugin-task.xml'
  schtasks /query /tn $taskName /xml ONE | Out-File -FilePath $xmlPath -Encoding unicode
  (Get-Content $xmlPath -Raw) -replace '<DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries>','<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>' -replace '<StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>','<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>' | Set-Content -Path $xmlPath -Encoding unicode
  schtasks /create /tn $taskName /xml $xmlPath /f | Out-String | Write-Output
  $t2 = Get-ScheduledTask -TaskName 'OBS-PLUGIN'
  Write-Output ('  now: DisallowOnBatteries=' + $t2.Settings.DisallowStartIfOnBatteries + ' StopOnBatteries=' + $t2.Settings.StopIfGoingOnBatteries)
}

Write-Output '===== 4. RUN THE TASK (must be inert: supervisor already alive) ====='
$log = Join-Path $repo 'daemon\supervisor.log'
$beforeLines = @(Get-Content $log -ErrorAction SilentlyContinue).Count
schtasks /run /tn $taskName | Out-String | Write-Output
Start-Sleep -Seconds 6
$sups = @(Get-CimInstance Win32_Process -Filter "Name='wscript.exe'" | Where-Object { $_.CommandLine -match 'start-invisible' } | ForEach-Object { $_.ProcessId })
Write-Output ('  supervisors now: ' + ($sups -join ',') + '  (expect exactly the original one)')
$agents = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'src.index\.js' } | ForEach-Object { $_.ProcessId })
Write-Output ('  node agents: ' + ($agents -join ','))
$info = Get-ScheduledTaskInfo -TaskName 'OBS-PLUGIN'
Write-Output ('  task LastTaskResult=' + $info.LastTaskResult + ' LastRunTime=' + $info.LastRunTime)
Write-Output '  new supervisor.log lines:'
@(Get-Content $log -ErrorAction SilentlyContinue) | Select-Object -Skip $beforeLines | ForEach-Object { Write-Output ('    ' + $_) }

Write-Output '===== 5. STREAM UNTOUCHED ====='
try { $st = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/stream/status' -TimeoutSec 5; Write-Output ('  state=' + $st.state + ' live=' + $st.live + ' airing=' + $st.airing + ' kbps=' + $st.source.kbps + ' uptimeMs=' + $st.uptimeMs) } catch { Write-Output ('  status error: ' + $_.Exception.Message) }
