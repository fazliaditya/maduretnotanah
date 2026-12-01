# Setup satu kali. Kunci tidak dicetak ke terminal atau disimpan dalam file.
$ErrorActionPreference = 'Stop'
Write-Host 'SETUP TERRALOKA VERCEL — jalankan setelah Neon PostGIS + environment variables siap.'
$base = (Read-Host 'Alamat website Vercel (https://xxxx.vercel.app)').Trim().TrimEnd('/')
if (-not $base.StartsWith('https://')) { throw 'Gunakan URL https:// yang valid.' }
$secureKey = Read-Host 'Masukkan TERRALOKA_SETUP_KEY' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try { $setupKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
$headers = @{ 'X-Setup-Key' = $setupKey }
$steps = @('schema','administrasi','toponimi','jalan','znt','persil','penggunaan_lahan')
foreach ($step in $steps) {
  Write-Host "Mengatur $step ..."
  try {
    $result = Invoke-RestMethod -Method Post -Uri "$base/api/setup?stage=$step" -Headers $headers -TimeoutSec 80
    Write-Host ($result | ConvertTo-Json -Compress)
  } catch {
    Write-Host "GAGAL pada tahap $step. Periksa URL, DATABASE_URL, PostGIS, dan log Vercel." -ForegroundColor Red
    throw
  }
}
Remove-Variable setupKey
Write-Host 'SELESAI. Hapus TERRALOKA_SETUP_KEY dari Vercel Environment Variables, kemudian Redeploy.' -ForegroundColor Green
