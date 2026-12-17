param([Parameter(Mandatory=$true)][string]$Root)
$ErrorActionPreference='Stop'
if($env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_ARCH -ne 'X64' -or
   $env:ImageOS -ne 'win25-vs2026' -or [Environment]::OSVersion.Version.Build -ne 26100){
 throw 'Unapproved toolchain host'
}
function Pin([string]$Path,[string]$SHA){
 $f=Get-Item -LiteralPath $Path
 if($f.PSIsContainer -or ($f.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Tool pin is not a physical regular file'}
 if((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $SHA){throw 'Reviewed tool pin mismatch'}
}
$node='C:\Program Files\nodejs\node.exe'
$native=Join-Path $env:USERPROFILE '.rustup\toolchains\stable-x86_64-pc-windows-msvc'
$cargo=Join-Path $native 'bin\cargo.exe'
$rustc=Join-Path $native 'bin\rustc.exe'
$msvc='C:\Program Files\Microsoft Visual Studio\18\Enterprise\VC\Tools\MSVC\14.52.37025'
$link=Join-Path $msvc 'bin\Hostx64\x64\link.exe'
$sdk='C:\Program Files (x86)\Windows Kits\10'
$um=Join-Path $sdk 'Lib\10.0.26100.0\um\x64'
$ucrt=Join-Path $sdk 'Lib\10.0.26100.0\ucrt\x64'
$vc=Join-Path $msvc 'lib\x64'
Pin $node 'f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825'
Pin $cargo '2f6ad610878d6bfcb3440ec9164f4260a009527446dde776917dd5d15ce01786'
Pin $rustc 'f541bdcfb8aa8d620aaefd9d61ef2766261e8aac163f63e210935093d72f92d2'
Pin $link '5aaf9365fabd86eb2a7f3fccd85c835e1453c462a93d44270058ba583414c276'
Pin (Join-Path (Split-Path $link) 'cvtres.exe') '3ff5863a972cfffd3761161d1ae70c2f663723e84c8c37b3a66661c765207c97'
Pin (Join-Path (Split-Path $link) 'mspdbcore.dll') 'b0c5a6f7ada4aa2e282d6107970b466051493297525aeddb5a0dbb8ab302f496'
Pin (Join-Path (Split-Path $link) 'mspdb140.dll') '5c9ff582676e863ce621c03c38fe7da512de6e57d4e2a5662c96bfa5dc30af65'
Pin (Join-Path $um 'kernel32.lib') '842f5ce7ad8cf5aab7491b791e7968d2be510ae93f4019d3311797289399d221'
Pin (Join-Path $um 'advapi32.lib') 'ecafe89a632a35b183c2129d2d8612b31a4d43a9cda78c4b2e3bc6b130ae3c6f'
Pin (Join-Path $um 'bcrypt.lib') '9fe31df255d17b0339391ff80a71bf2c5d442cc301bd2fe6eeea00b626f10785'
Pin (Join-Path $um 'crypt32.lib') 'eccee5cb58221f1d9eabecd38f7eb66f323b7e63e756593d403475ac71fd4a04'
Pin (Join-Path $um 'ole32.lib') 'f7b6d1e4a2f2a16c6a78ed821c8aa7f0b488112bb4da778285086e4588ca197a'
Pin (Join-Path $um 'shell32.lib') 'c6a7ee4c2f67832d9d73700ff778cddd818c57f5b5355195e0dea00b79d2fe8e'
$active=(& $rustc --print sysroot).Trim()
if($LASTEXITCODE -or $active -ne $native){throw 'Unexpected active Rust sysroot'}
$lib=(& $rustc --print target-libdir --target x86_64-pc-windows-msvc).Trim()
if($LASTEXITCODE -or $lib -ne (Join-Path $native 'lib\rustlib\x86_64-pc-windows-msvc\lib')){throw 'Unexpected active Rust libstd'}
Pin (Join-Path $lib 'libstd-1f187c4060916d30.rlib') '508ce284672c8c3836f5376f0c6957abefe0c3fe454503dde1c7daae2d2253e5'
foreach($p in @($vc,$ucrt,$um,(Join-Path $sdk 'bin\10.0.26100.0\x64'))){
 $dir=Get-Item -LiteralPath $p
 if(!$dir.PSIsContainer -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Bad native dependency directory'}
}
# Make the effective linker/libs deterministic, but do not claim every SDK file is independently hashed.
foreach($k in @('RUSTFLAGS','CARGO_ENCODED_RUSTFLAGS','CARGO_BUILD_RUSTFLAGS','CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS',
                'RUSTC_WRAPPER','RUSTC_WORKSPACE_WRAPPER','LIBPATH','LINK','_LINK_','NODE_OPTIONS','NODE_PATH')){
 Remove-Item "Env:$k" -ErrorAction SilentlyContinue
}
$env:RUSTC=$rustc
$env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER=$link
$env:LIB=@($vc,$ucrt,$um) -join ';'
$env:Path=@((Split-Path $node),(Split-Path $cargo),(Split-Path $link),(Join-Path $sdk 'bin\10.0.26100.0\x64'),(Join-Path $env:SystemRoot 'System32'),$env:SystemRoot) -join ';'
$env:TESSERACT_QA_CARGO=$cargo
$env:TESSERACT_FRESH_ONLY_QA='1'
Write-Output ('Qualified runner tool family: '+$env:ImageOS+' / '+$env:ImageVersion+' / '+$env:RUNNER_ARCH)
& $node --version; if($LASTEXITCODE){throw 'Node version query failed'}
& $cargo --version; if($LASTEXITCODE){throw 'Cargo version query failed'}
& $rustc --version; if($LASTEXITCODE){throw 'Rust compiler version query failed'}
Push-Location (Join-Path $Root 'app')
try {
 npm.cmd ci --no-audit --no-fund
 if($LASTEXITCODE){throw 'Locked JS dependency hydration failed'}
} finally {Pop-Location}
$stage=Join-Path $Root 'prototype\tauri-sidecar'
& $node (Join-Path $stage 'stage.mjs') --resources-only
if($LASTEXITCODE){throw 'Pinned portable Node/frontend bundle staging failed'}
& $node (Join-Path $stage 'build-fresh-qa.mjs')
if($LASTEXITCODE){throw 'Paired native build / NSIS failed'}
& $node (Join-Path $stage 'test\desktop\windows-fresh-placement-qa.mjs')
if($LASTEXITCODE){throw 'Installed fresh workspace fixture failed'}
