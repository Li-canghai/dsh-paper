$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

try {
    $Request = [Console]::In.ReadToEnd() | ConvertFrom-Json
    if ($Request.task -eq 'certificates') {
        $Certificates = @()
        foreach ($Location in @('CurrentUser', 'LocalMachine')) {
            foreach ($StoreName in @('Root', 'CertificateAuthority')) {
                $Store = New-Object System.Security.Cryptography.X509Certificates.X509Store($StoreName, $Location)
                try {
                    $Store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly)
                    foreach ($Certificate in $Store.Certificates) {
                        $Certificates += '-----BEGIN CERTIFICATE-----' + "`n" + [Convert]::ToBase64String($Certificate.RawData) + "`n-----END CERTIFICATE-----"
                    }
                } finally { $Store.Close() }
            }
        }
        @{ certificates = @($Certificates) } | ConvertTo-Json -Compress
        exit 0
    }
    $Destination = [Uri]$Request.url
    if ($Destination.Scheme -notin @('http', 'https')) { exit 1 }
    $SystemProxy = [System.Net.WebRequest]::GetSystemWebProxy()
    $ProxyAddress = $SystemProxy.GetProxy($Destination)
    $Address = $null
    if ($null -ne $ProxyAddress -and $ProxyAddress.AbsoluteUri -ne $Destination.AbsoluteUri) {
        $Address = $ProxyAddress.AbsoluteUri
    }
    @{ proxy = $Address } | ConvertTo-Json -Compress
} catch {
    # Configuration values and proxy authentication details stay out of diagnostics.
    exit 1
}
