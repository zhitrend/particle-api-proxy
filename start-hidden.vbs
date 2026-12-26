Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = base
shell.Run "cmd /c node """ & base & "\server.mjs"" >> """ & base & "\proxy.log"" 2>&1", 0, False
