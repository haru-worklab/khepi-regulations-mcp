param([Parameter(Mandatory=$true)][string]$Directory, [switch]$Initialize, [switch]$Serve)
$ErrorActionPreference = 'Stop'
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($Initialize) {
    # Apply only to a directory just created by this import.
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($user)
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $user, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($Directory, $acl)
}
function Confirm-Access {
    $paths = @($Directory)
    foreach ($name in 'access.json','regulations.sqlite') {
        $file = [IO.Path]::Combine($Directory, $name)
        if ([IO.File]::Exists($file)) { $paths += $file }
    }
    foreach ($item in $paths) {
        if ([IO.File]::GetAttributes($item) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
        $acl = if ($item -eq $Directory) { [IO.Directory]::GetAccessControl($item) } else { [IO.File]::GetAccessControl($item) }
        if ($trusted -notcontains $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) { throw 'Unexpected owner' }
        $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.Sddl)
        if ($null -eq $raw.DiscretionaryAcl) { throw 'Missing DACL' }
        foreach ($ace in $raw.DiscretionaryAcl) {
            if ($ace.AceType -ne 'AccessDenied' -and $trusted -notcontains $ace.SecurityIdentifier.Value) { throw 'Unexpected access entry' }
        }
    }
}

if ($Serve) {
    while ($null -ne [Console]::ReadLine()) {
        try { Confirm-Access; [Console]::WriteLine('OK') }
        catch { [Console]::WriteLine('DENIED') }
    }
} else { Confirm-Access }
