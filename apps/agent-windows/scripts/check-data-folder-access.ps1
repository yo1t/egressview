# Installs the MSI over a data folder an earlier version left and checks who
# can open what is in it. For a throwaway CI machine: it installs a service,
# and refuses to run anywhere else.
param([Parameter(Mandatory = $true)] [string] $MsiPath)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This installs and removes the Agent. It runs on a CI machine only.' }
$root = Join-Path $env:ProgramFiles 'EgressView Agent'
$data = Join-Path $root 'service\data'
if (Test-Path -LiteralPath $root) { throw "The Agent is already on this machine: $root" }
$msi = (Resolve-Path -LiteralPath $MsiPath).Path
$log = Join-Path $env:RUNNER_TEMP 'data-folder-access.log'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value

function Get-Grants([string] $path) {
    (Get-Acl -LiteralPath $path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
        Where-Object { $_.AccessControlType -eq 'Allow' }
}
function Invoke-Installer([string] $verb) {
    $run = Start-Process msiexec.exe -ArgumentList @($verb, "`"$msi`"", '/qn', '/norestart', '/l*v', "`"$log`"") -Wait -PassThru
    if ($run.ExitCode -ne 0) {
        # What failed stands just above "Return value 3"; the end of the log
        # is a list of properties.
        Select-String -LiteralPath $log -Pattern 'Return value 3|\berror \d{4}\b|icacls' -Context 12, 2 | Select-Object -First 8 | Out-String -Width 400
        throw "msiexec $verb failed: $($run.ExitCode)"
    }
}

# As 0.1.203 and before left it: what Program Files hands down, and one entry
# of its own. Guests stands for someone the Agent used to answer.
$former = 'S-1-5-32-546'
New-Item -Path 'HKLM:\SOFTWARE\EgressView\Agent' -Force | Out-Null
Set-ItemProperty 'HKLM:\SOFTWARE\EgressView\Agent' -Name AllowedUserSid -Value $former
New-Item -ItemType Directory -Force -Path (Join-Path $data 'country') | Out-Null
& icacls.exe $data /grant '*S-1-5-19:(OI)(CI)M' "*${former}:(OI)(CI)RX" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls failed: $LASTEXITCODE" }
$old = @((Join-Path $data 'decoy-attempts.json'), (Join-Path $data 'country\old.mmdb'))
$old | ForEach-Object { Set-Content -LiteralPath $_ -Value '[]' }
foreach ($file in $old) {
    if ('S-1-5-32-545' -notin (Get-Grants $file).IdentityReference.Value) { throw "The check proves nothing: Users could not read $file before." }
}

Invoke-Installer '/i'
try {
    (Get-Service EgressViewAgent).WaitForStatus('Running', [TimeSpan]::FromSeconds(30))
    # Written by the service, so it can still write here.
    $database = Join-Path $data 'egressview-agent.db'
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    while (-not (Test-Path -LiteralPath $database) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
    if (-not (Test-Path -LiteralPath $database)) { throw 'The service wrote no database.' }

    $read = [Security.AccessControl.FileSystemRights]::Read
    $change = [Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    $expected = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-19', $me) | Sort-Object
    $bad = @()
    foreach ($item in @(Get-Item -LiteralPath $data) + @(Get-ChildItem -LiteralPath $data -Recurse -Force)) {
        $grants = @(Get-Grants $item.FullName)
        $who = @($grants.IdentityReference.Value | Sort-Object -Unique)
        Write-Host "$($item.FullName.Substring($root.Length)): $($who -join ', ')"
        if (($who -join ' ') -ne ($expected -join ' ')) { $bad += "$($item.FullName): open to $($who -join ', ')" }
        $mine = $grants | Where-Object { $_.IdentityReference.Value -eq $me }
        if (-not ($mine | Where-Object { ($_.FileSystemRights -band $read) -eq $read })) { $bad += "$($item.FullName): the Agent's user cannot read it" }
        if ($mine | Where-Object { $_.FileSystemRights -band $change }) { $bad += "$($item.FullName): the Agent's user can change it" }
    }
    if ($bad.Count) { throw ($bad -join [Environment]::NewLine) }
    Write-Host 'Only Windows, administrators, the service and the Agent''s user can open the data folder.'

    # The service that reads names from connections (P3-227): not running
    # until asked for, started by the Agent's own limited account, and gone
    # when the setting is turned off.
    $names = Get-CimInstance Win32_Service -Filter "Name='EgressViewAgentNames'"
    if (-not $names -or $names.StartName -ne 'LocalSystem' -or $names.StartMode -ne 'Manual' -or $names.State -ne 'Stopped') { throw "The names service is not as it should be: $($names | Out-String)" }
    function Send-Agent([hashtable] $request) {
        $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', 'egressview-agent-v1', 'InOut')
        try {
            $pipe.Connect(10000)
            $writer = [IO.StreamWriter]::new($pipe); $writer.AutoFlush = $true
            $writer.WriteLine(($request + @{ v = 1 } | ConvertTo-Json -Compress))
            [IO.StreamReader]::new($pipe).ReadLine() | ConvertFrom-Json
        }
        finally { $pipe.Dispose() }
    }
    function Wait-Until([string] $what, [scriptblock] $condition) {
        $until = [DateTime]::UtcNow.AddSeconds(40)
        while (-not (& $condition)) {
            if ([DateTime]::UtcNow -gt $until) { throw "Not within 40 seconds: $what. $((Send-Agent @{ op = 'status' }).data.connectionNames | ConvertTo-Json -Compress)" }
            Start-Sleep -Milliseconds 500
        }
    }
    if ((Send-Agent @{ op = 'status' }).data.connectionNames.enabled) { throw 'Reading names from connections is on in a new installation.' }
    if ((Send-Agent @{ op = 'set-connection-names'; enabled = $true }).status -ne 'ok') { throw 'The setting could not be turned on.' }
    Wait-Until 'the names service answers' { (Send-Agent @{ op = 'status' }).data.connectionNames.state -in 'reading', 'unavailable' }
    if ((Get-Service EgressViewAgentNames).Status -ne 'Running') { throw 'The Agent could not start the names service.' }
    $status = (Send-Agent @{ op = 'status' }).data.connectionNames
    if ($status.failure -eq 'not-in-this-windows') { Write-Host 'This Windows has no Packet Monitor API; reading itself was not checked.' }
    else {
        Wait-Until 'a name is read' {
            curl.exe --silent --output NUL --max-time 10 https://github.com
            (Send-Agent @{ op = 'status' }).data.connectionNames.read -gt 0
        }
        Write-Host "Names were read: $((Send-Agent @{ op = 'status' }).data.connectionNames | ConvertTo-Json -Compress)"
    }
    if ((Send-Agent @{ op = 'set-connection-names'; enabled = $false }).status -ne 'ok') { throw 'The setting could not be turned off.' }
    (Get-Service EgressViewAgentNames).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    Write-Host 'The names service runs only while the setting is on.'
}
finally { Invoke-Installer '/x' }
if (Get-Service EgressViewAgentNames -ErrorAction SilentlyContinue) { throw 'The names service was left behind.' }
