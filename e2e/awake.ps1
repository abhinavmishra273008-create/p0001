# Asks Windows not to go to sleep or hibernate while the six-hour test runs. No setting is changed: the request ends with this process.
#   powershell -NoProfile -Command "& { <this file> } "   or: awake.ps1 -Hours 6.5
param([double]$Hours = 5)
Add-Type -Name Power -Namespace Test -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$end = (Get-Date).AddHours($Hours)
while ((Get-Date) -lt $end) { [void][Test.Power]::SetThreadExecutionState([uint32]"0x80000001"); Start-Sleep -Seconds 30 }
[void][Test.Power]::SetThreadExecutionState([uint32]"0x80000000")
