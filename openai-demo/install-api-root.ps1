# Run manually only after approving the change to Windows certificate trust.
$ErrorActionPreference='Stop'
$taskRoot=Split-Path $PSScriptRoot -Parent
$taskCertificatePath=Join-Path $taskRoot '.runtime/php/russian-trusted-root.crt'
$expectedSha256='D26D2D0231B7C39F92CC738512BA54103519E4405D68B5BD703E9788CA8ECF31'
if(!(Test-Path -LiteralPath $taskCertificatePath)){throw 'The prepared public root certificate was not found.'}
$taskCertificate=[Security.Cryptography.X509Certificates.X509Certificate2]::new($taskCertificatePath)
$taskHashAlgorithm=[Security.Cryptography.SHA256]::Create()
try{$actualSha256=([BitConverter]::ToString($taskHashAlgorithm.ComputeHash($taskCertificate.RawData))).Replace('-','')}
finally{$taskHashAlgorithm.Dispose()}
if($actualSha256 -ne $expectedSha256){throw 'The certificate fingerprint does not match the prepared Russian Trusted Root CA.'}
if($taskCertificate.NotBefore -gt (Get-Date) -or $taskCertificate.NotAfter -lt (Get-Date)){throw 'The certificate is not currently valid.'}
$taskExisting=Get-ChildItem Cert:\CurrentUser\Root | Where-Object {$_.Thumbprint -eq $taskCertificate.Thumbprint}
if(!$taskExisting){Import-Certificate -FilePath $taskCertificatePath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null}
Write-Output ('Installed for current Windows user: '+$taskCertificate.Subject)
Write-Output ('SHA-256: '+$actualSha256)
