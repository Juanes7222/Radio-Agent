Option Explicit

' Restart helper: it stops the agent's node process and lets the supervisor
' start a fresh copy (or starts the supervisor when none is alive).
'
' It never runs node itself and never spawns a console child: this PC shows
' even "hidden" cmd windows as Windows Terminal windows, so the old
' netstat/taskkill loop opened a terminal every second.

Dim shell
Dim fso
Dim currentDir
Dim waited

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = currentDir

StopAgent

' The supervisor relaunches node after a 2s backoff, so give it room.
waited = 0
Do While waited < 20 And Not AgentRunning()
    WScript.Sleep 1000
    waited = waited + 1
Loop

If Not AgentRunning() Then
    ' Nobody was supervising the agent, so start the supervisor.
    On Error Resume Next
    shell.Run "wscript.exe """ & currentDir & "\start-invisible.vbs""", 0, False
    On Error GoTo 0
End If

' Terminates every node process running src\index.js through WMI, which needs
' no taskkill/cmd window.
Sub StopAgent()
    Dim wmi
    Dim procs
    Dim proc
    Dim cmd

    On Error Resume Next
    Set wmi = GetObject("winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2")
    Set procs = wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name = 'node.exe'")
    If Err.Number <> 0 Then
        Err.Clear
        On Error GoTo 0
        Exit Sub
    End If

    For Each proc In procs
        cmd = ""
        If Not IsNull(proc.CommandLine) Then cmd = proc.CommandLine
        If InStr(1, cmd, "src\index.js", vbTextCompare) > 0 Or InStr(1, cmd, "src/index.js", vbTextCompare) > 0 Then
            proc.Terminate
            Err.Clear
        End If
    Next
    Err.Clear
    On Error GoTo 0
End Sub

' True when some node process is running src\index.js, whoever started it.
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
