param([Parameter(Mandatory=$true)][string]$Directory, [switch]$Initialize)
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($Initialize) {
    # Apply only to a directory just created by this import.
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($user)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($Directory, $acl)
}
$paths = @($Directory)
foreach ($name in 'access.json','regulations.sqlite') {
    $file = Join-Path $Directory $name
    if (Test-Path -LiteralPath $file) { $paths += $file }
}
foreach ($item in $paths) {
    if ((Get-Item -Force -LiteralPath $item).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
    $acl = if ($item -eq $Directory) { [IO.Directory]::GetAccessControl($item) } else { [IO.File]::GetAccessControl($item) }
    if ($trusted -notcontains $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw 'Unexpected owner' }
    $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.Sddl)
    if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
    foreach ($ace in $raw.DiscretionaryAcl) {
        if ($ace.AceType -ne 'AccessDenied' -and $trusted -notcontains $ace.SecurityIdentifier.Value) { throw 'Unexpected access entry' }
    }
}
