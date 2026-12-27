Option Explicit

' Supervisor for the agent, and the only place where node is started.
'
' Every process check goes through WMI on purpose: this PC uses Windows
' Terminal as the default terminal application, so a console child (even one
' started "hidden") and every WshShell.Exec call open a visible terminal
' window. The old netstat check with Exec did that every 5 seconds and, with
' two autostart entries, left the computer unusable.

Const POLL_MS = 10000
Const STALE_LOCK_SECONDS = 120

Dim shell
Dim fso
Dim currentDir
Dim lockDir
Dim exitCode
Dim retries
Dim backoff
Dim startedAt
Dim ranFor

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = currentDir
lockDir = fso.BuildPath(currentDir, "daemon\supervisor.lock")

' Two autostart entries (scheduled task + Startup shortcut) used to stack
' supervisors that fought over port 3000. Only the lock owner supervises.
If Not AcquireLock() Then
    Log "another supervisor is already running; exiting"
    WScript.Quit 0
End If

retries = 0

Do
    ' An agent left behind by an earlier supervisor already serves the port:
    ' launching another copy would only add EADDRINUSE failures to the log.
    Do While AgentRunning()
        WScript.Sleep POLL_MS
    Loop

    startedAt = Timer
    exitCode = RunNode()

    If exitCode = 0 Then
        Log "node exited cleanly; supervisor stops"
        Exit Do
    End If

    ranFor = Timer - startedAt
    If ranFor < 0 Then ranFor = ranFor + 86400
    ' A run that lasted a while was healthy: start the backoff over.
    If ranFor > 120 Then retries = 0

    retries = retries + 1
    Select Case retries
        Case 1
            backoff = 2000
        Case 2
            backoff = 5000
        Case 3
            backoff = 15000
        Case 4
            backoff = 30000
        Case Else
            backoff = 60000
    End Select

    Log "node exited with code " & exitCode & "; retry " & retries & " in " & (backoff \ 1000) & "s"
    WScript.Sleep backoff
Loop

ReleaseLock

' --- launching ---------------------------------------------------------------

' Runs node directly (no cmd layer). The VBScript error is swallowed so a
' missing node.exe never turns into a modal "Windows Script Host" dialog.
Function RunNode()
    RunNode = -1
    On Error Resume Next
    RunNode = shell.Run("node src\index.js", 0, True)
    If Err.Number <> 0 Then
        RunNode = -1
        Err.Clear
    End If
    On Error GoTo 0
End Function

' --- single supervisor -------------------------------------------------------

Function AcquireLock()
    Dim parent

    AcquireLock = False

    parent = fso.GetParentFolderName(lockDir)
    If Not fso.FolderExists(parent) Then
        On Error Resume Next
        fso.CreateFolder parent
        On Error GoTo 0
    End If

    If CreateLock() Then
        AcquireLock = True
        Exit Function
    End If

    ' The lock outlived its owner (crash, power cut): take it over, but never
    ' while an agent is already being served.
    If AgentRunning() Then Exit Function
    If Not LockIsStale() Then Exit Function

    On Error Resume Next
    fso.DeleteFolder lockDir, True
    On Error GoTo 0

    AcquireLock = CreateLock()
End Function

Function CreateLock()
    CreateLock = False
    On Error Resume Next
    fso.CreateFolder lockDir
    If Err.Number = 0 Then CreateLock = True
    Err.Clear
    On Error GoTo 0
End Function

Function LockIsStale()
    Dim folder

    LockIsStale = False
    On Error Resume Next
    Set folder = fso.GetFolder(lockDir)
    If Err.Number = 0 Then
        LockIsStale = DateDiff("s", folder.DateLastModified, Now) > STALE_LOCK_SECONDS
    End If
    Err.Clear
    On Error GoTo 0
End Function

Sub ReleaseLock()
    On Error Resume Next
    fso.DeleteFolder lockDir, True
    On Error GoTo 0
End Sub

' --- agent state -------------------------------------------------------------

' True when some node process is running src\index.js, whoever started it.
' WMI is used instead of netstat/tasklist so that no console window can flash.
Function AgentRunning()
    Dim wmi
    Dim procs
    Dim proc
    Dim cmd

    AgentRunning = False

    On Error Resume Next
    Set wmi = GetObject("winmgmts:\\.\root\cimv2")
    Set procs = wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name = 'node.exe'")
    If Err.Number <> 0 Then
        Err.Clear
        On Error GoTo 0
        Exit Function
    End If

    For Each proc In procs
        cmd = ""
        If Not IsNull(proc.CommandLine) Then cmd = proc.CommandLine
        If InStr(1, cmd, "src\index.js", vbTextCompare) > 0 Or InStr(1, cmd, "src/index.js", vbTextCompare) > 0 Then
            AgentRunning = True
            Err.Clear
            On Error GoTo 0
            Exit Function
        End If
    Next
    Err.Clear
    On Error GoTo 0
End Function

' --- diagnostics -------------------------------------------------------------

' Appends to daemon\supervisor.log (the same folder the agent logs in).
Sub Log(message)
    Dim stream
    Dim logFile

    logFile = fso.BuildPath(currentDir, "daemon\supervisor.log")
    On Error Resume Next
    Set stream = fso.OpenTextFile(logFile, 8, True)
    If Err.Number = 0 Then
        stream.WriteLine Now & " " & message
        stream.Close
    End If
    Err.Clear
    On Error GoTo 0
End Sub
