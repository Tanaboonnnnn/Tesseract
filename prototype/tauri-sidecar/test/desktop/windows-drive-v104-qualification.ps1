# Hosted-runner only; never import data from the current computer.
$ErrorActionPreference='Stop'
if($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
   $env:RUNNER_ARCH -ne 'X64' -or $env:GITHUB_REF_NAME -ne 'qa/tesseract-drive-1.0.4-native'){
 throw 'Exact standard hosted Windows QA branch only'
}
$root=(Resolve-Path -LiteralPath $env:GITHUB_WORKSPACE).Path
$local=[Environment]::GetFolderPath('LocalApplicationData')
$install=Join-Path $local 'Tesseract Desktop Candidate'
$state=Join-Path $local 'Tesseract Desktop Candidate Data'
$work=Join-Path $env:RUNNER_TEMP 'tesseract-v104-upgrade'
$output=Join-Path $env:RUNNER_TEMP 'tesseract-v104-windows-qualified'
foreach($p in @($install,$state,$work,$output)){
 if(Test-Path -LiteralPath $p){throw 'Refusing preexisting Candidate or qualification directory'}
}
[void][IO.Directory]::CreateDirectory($work)
$old=Join-Path $work 'Tesseract-1.0.3-Windows-x64-Setup.exe'
$oldHash='c73f6e367f3c3c46fae380650f30a1a2cbacc750cfe0b87bfa003318453863d9'
$oldSize=27893912
Invoke-WebRequest -UseBasicParsing -ErrorAction Stop -TimeoutSec 120 -Uri 'https://github.com/Tanaboonnnnn/Tesseract/releases/download/v1.0.3/Tesseract-1.0.3-Windows-x64-Setup.exe' -OutFile $old
function SHA($file){(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()}
if((Get-Item $old).Length -ne $oldSize -or (SHA $old) -cne $oldHash){throw 'Published Windows baseline digest mismatch'}
$pack=Join-Path $root 'prototype\tauri-sidecar\src-tauri\target\candidate\x86_64-pc-windows-msvc\release\bundle\nsis'
$report=Get-Content -Raw -LiteralPath (Join-Path $pack 'candidate-build.json')|ConvertFrom-Json
if($report.type -ne 'unsigned-nsis-desktop-candidate' -or $report.version -ne '1.0.4' -or $report.target -ne 'x86_64-pc-windows-msvc' -or
  $report.filename -notmatch '^[A-Za-z0-9_. -]+x64-setup\.exe$'){throw 'Wrong exact Windows build receipt'}
$planned=Join-Path $pack $report.filename
if((Get-Item $planned).Length -ne $report.setupBytes -or (SHA $planned) -cne $report.setupSha256){throw 'Built Windows bytes differ from receipt'}
$current=Join-Path $work 'Tesseract-1.0.4-Windows-x64-Setup.exe'
Copy-Item -LiteralPath $planned -Destination $current
if((SHA $current) -cne $report.setupSha256){throw 'Windows copy mismatch'}
function WriteReceipt($p,$o){
 [IO.File]::WriteAllText($p,($o|ConvertTo-Json -Depth 5 -Compress)+[char]10,[Text.UTF8Encoding]::new($false))
}
WriteReceipt (Join-Path $work 'qualified-new-windows-setup.json') ([ordered]@{
 source=$env:GITHUB_SHA; run=$env:GITHUB_RUN_ID; attempt=1; setupBytes=$report.setupBytes; setupSha256=$report.setupSha256;
 helperSha256=(SHA (Join-Path $root 'prototype\tauri-sidecar\src-tauri\binaries\tesseract-sidecar-x86_64-pc-windows-msvc.exe'));
 backendSha256=(SHA (Join-Path $root 'prototype\tauri-sidecar\src-tauri\staged\backend\server.mjs'));
 nodeSha256=(SHA (Join-Path $root 'prototype\tauri-sidecar\src-tauri\staged\node\node.exe'))
})
$proc=Start-Process -FilePath $old -ArgumentList '/S' -PassThru
if(!$proc.WaitForExit(120000) -or $proc.ExitCode -ne 0){throw 'Pinned old NSIS installation failed'}
$payload=Join-Path $install 'p5'
$sidecar=Join-Path $install 'tesseract-sidecar.exe'
$node=Join-Path $payload 'node\node.exe'
$backend=Join-Path $payload 'backend\server.mjs'
WriteReceipt (Join-Path $work 'previous-install-receipt.json') ([ordered]@{
 version='1.0.3'; installerBytes=$oldSize; installerSha256=$oldHash;
 helperSha256=(SHA $sidecar); backendSha256=(SHA $backend); nodeSha256=(SHA $node)
})
$newStage=Join-Path $root 'prototype\tauri-sidecar\src-tauri\staged'
$driveScript=Join-Path $root 'prototype\tauri-sidecar\test\desktop\installed-drive-smoke.mjs'
$build=(& $node --input-type=module -e "import {createHash} from 'node:crypto';import {readFileSync} from 'node:fs';import {join} from 'node:path';const h=createHash('sha256'); for(const key of ['backend/server.mjs','web/index.html']) {const b=readFileSync(join(process.argv[1],key));h.update(b.length+':').update(b)};console.log(h.digest('hex'))" $newStage).Trim()
if($LASTEXITCODE -or $build -cnotmatch '^[a-f0-9]{64}$'){throw 'New packaged runtime identity unavailable'}
$env:TESSERACT_INSTALLER_SMOKE='1'
$env:TESSERACT_QA_STABLE_UPGRADE_ROOT=$work
# Bind the exact executable selected by actions/setup-node, outside the NSIS tree.
$toolCache=(Resolve-Path -LiteralPath $env:RUNNER_TOOL_CACHE -ErrorAction Stop).ProviderPath
$expected=(Resolve-Path -LiteralPath (Join-Path $toolCache 'node\24.22.3\x64\node.exe') -ErrorAction Stop).ProviderPath
$binary=Get-Item -LiteralPath $expected
if($binary.PSIsContainer -or ($binary.Attributes -band [IO.FileAttributes]::ReparsePoint)){
 throw 'Pinned CI Node is not a regular executable'
}
# PowerShell's command execution chooses one PATH entry; process.execPath is its
# own identity. Require the exact setup-node toolcache entry and reject all else.
$probe=@(& node.exe -p 'JSON.stringify([process.execPath,process.versions.node,process.platform,process.arch])')
if($LASTEXITCODE -or $probe.Count -ne 1){throw 'Expected one setup-node executable identity'}
$identity=ConvertFrom-Json -InputObject $probe[0] -NoEnumerate
if($identity.Count -ne 4 -or $identity[1] -cne '24.22.3' -or $identity[2] -cne 'win32' -or $identity[3] -cne 'x64' -or
   ![string]::Equals($identity[0],$expected,[StringComparison]::OrdinalIgnoreCase)){
 throw 'Active Node does not match the exact hosted setup-node runtime'
}
$nodeOnRunner=$expected
# External runner Node is not replaced while the nested fixture upgrades and
# rolls back the actual installed runtime. Fake transport only, no browser.
$records=@(& $nodeOnRunner $driveScript $payload $build)
if($LASTEXITCODE){throw 'Actual installed Windows Drive upgrade/rollback failed'}
$proof=@($records|Where-Object { $_ -match '^\{"exercised":"stable-dos-path-installed-native-upgrade",' })
if($proof.Count -ne 1){throw 'Missing unique native Drive hotfix proof'}
$source=$proof[0]|ConvertFrom-Json
if($source.oldFailure -cne 'corrupt' -or $source.newSync -cne 'current' -or
   $source.oldProfileKeyPreserved -ne $true -or $source.priorCiphertextAndSettingsRetained -ne $true -or
   $source.reauthorized -ne $false -or $source.duplicateUpload -ne $false -or
   ($source.interruptedPreservedWithoutUpload -ne $true) -or $source.pendingRollbackFenced -ne $true -or $source.matrixPassed -ne $true -or $source.rollbackPreserved -ne $true -or $source.liveProvider -ne $false){throw 'Incomplete stable upgrade proof'}
[void][IO.Directory]::CreateDirectory($output)
Copy-Item -LiteralPath $current -Destination (Join-Path $output 'Tesseract-1.0.4-Windows-x64-Setup.exe')
if((SHA (Join-Path $output 'Tesseract-1.0.4-Windows-x64-Setup.exe')) -cne $report.setupSha256){throw 'Qualified output changed'}
WriteReceipt (Join-Path $output 'windows-proof.json') ([ordered]@{
 source=$env:GITHUB_SHA; run=$env:GITHUB_RUN_ID; attempt=1; platform='windows-x64';
 sha256=$report.setupSha256; bytes=$report.setupBytes; oldAssetSha256=$oldHash; evidence=$source
})
$proof[0]
