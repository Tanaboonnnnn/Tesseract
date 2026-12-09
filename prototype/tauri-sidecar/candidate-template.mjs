// Patch an exact Tauri CLI 2.13.0 template; refuse any upstream drift before building.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export const CLI = '@tauri-apps/cli@2.13.0';
export const TEMPLATE_URL = 'https://raw.githubusercontent.com/tauri-apps/tauri/tauri-cli-v2.13.0/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi';
const templateSha256 = 'c9de2fe1eb581c8a0b23efb1d9eae010a1b8f5b559db19c93de1abd802b6a551';

const protection = String.raw`
; Candidate always uses the exact current user's default executable directory.
!macro CandidateAbort message
  ⸮{If} ⸮{Silent}
    !insertmacro WriteErrorToConsole "⸮{message}"
  ⸮{Else}
    MessageBox MB_OK|MB_ICONSTOP "⸮{message}"
  ⸮{EndIf}
  SetErrorLevel 4
  Quit
!macroend

!macro CandidatePath expectedPresent
  ⸮{If} $INSTDIR != "$LOCALAPPDATA\⸮{PRODUCTNAME}"
    !insertmacro CandidateAbort "Install only in the default local Candidate directory."
  ⸮{EndIf}
  System::Call 'Kernel32::GetFileAttributesW(w "$INSTDIR") i .r2 ?e'
  Pop $3
  ⸮{If} $2 = -1
    ⸮{If} "⸮{expectedPresent}" == "yes"
      !insertmacro CandidateAbort "The registered Candidate directory is unavailable."
    ⸮{EndIf}
    ⸮{If} $3 != 2
    ⸮{AndIf} $3 != 3
      !insertmacro CandidateAbort "Cannot verify the default Candidate directory."
    ⸮{EndIf}
  ⸮{Else}
    IntOp $0 $2 & 0x410
    ⸮{If} $0 != 0x10
      !insertmacro CandidateAbort "Refusing a redirected or non-directory Candidate path."
    ⸮{EndIf}
    ⸮{If} "⸮{expectedPresent}" == "no"
      ClearErrors
      FindFirst $0 $1 "$INSTDIR\*"
      ⸮{If} ⸮{Errors}
        !insertmacro CandidateAbort "Cannot verify the Candidate install directory is empty."
      ⸮{EndIf}
      ⸮{DoWhile} $1 != ""
        ⸮{If} $1 != "."
        ⸮{AndIf} $1 != ".."
          FindClose $0
          !insertmacro CandidateAbort "Close and uninstall the existing Candidate before installing another build."
        ⸮{EndIf}
        ClearErrors
        FindNext $0 $1
        ⸮{If} ⸮{Errors}
          ⸮{ExitDo}
        ⸮{EndIf}
      ⸮{Loop}
      FindClose $0
    ⸮{EndIf}
  ⸮{EndIf}
!macroend

!macro CandidateExecutableClosed file
  System::Call 'Kernel32::CreateFileW(w "⸮{file}", i 0x40000000, i 7, p 0, i 3, i 0, p 0) p .r0'
  ⸮{If} $0 = -1
    !insertmacro CandidateAbort "Close the Candidate and any Candidate MCP clients before uninstalling. No processes were stopped."
  ⸮{EndIf}
  System::Call 'Kernel32::CloseHandle(p r0)'
!macroend

!macro CandidatePhysicalEntry file expectedType
  System::Call 'Kernel32::GetFileAttributesW(w "⸮{file}") i .r2 ?e'
  Pop $3
  ⸮{If} $2 = -1
    ⸮{If} $3 != 2
    ⸮{AndIf} $3 != 3
      !insertmacro CandidateAbort "Cannot verify Candidate package files. Nothing was removed."
    ⸮{EndIf}
  ⸮{Else}
    IntOp $0 $2 & 0x410
    ⸮{If} $0 != ⸮{expectedType}
      !insertmacro CandidateAbort "Refusing redirected Candidate package contents. Nothing was removed."
    ⸮{EndIf}
  ⸮{EndIf}
!macroend
`.replaceAll('⸮{', String.fromCharCode(36) + '{');
const validateUninstall = String.raw`
  !insertmacro CandidatePath "yes"
  ReadRegStr $0 SHCTX "⸮{UNINSTKEY}" "InstallLocation"
  ⸮{If} $0 != '$\"$INSTDIR$\"'
    !insertmacro CandidateAbort "Refusing an unregistered Candidate installation."
  ⸮{EndIf}

  ; Check the same exact release payload paths that the stock uninstaller removes.
  ; Reject junctions and other reparse entries even when nested below the install root.
  {{#each resources_ancestors}}
  !insertmacro CandidatePhysicalEntry "$INSTDIR\\{{this}}" 0x10
  {{/each}}
  {{#each resources}}
  !insertmacro CandidatePhysicalEntry "$INSTDIR\\{{this.[1]}}" 0
  {{/each}}
  {{#each binaries}}
  !insertmacro CandidatePhysicalEntry "$INSTDIR\\{{this}}" 0
  {{/each}}
  !insertmacro CandidatePhysicalEntry "$INSTDIR\⸮{MAINBINARYNAME}.exe" 0
  !insertmacro CandidatePhysicalEntry "$INSTDIR\uninstall.exe" 0

  ; Never use the upstream Restart Manager shutdown (including in silent mode).
  ; Windows normally denies writable opening of a mapped executable image.
  !insertmacro CandidateExecutableClosed "$INSTDIR\⸮{MAINBINARYNAME}.exe"
  !insertmacro CandidateExecutableClosed "$INSTDIR\tesseract-sidecar.exe"
  !insertmacro CandidateExecutableClosed "$INSTDIR\p5\node\node.exe"
`.replaceAll('⸮{', String.fromCharCode(36) + '{');

export function patchCandidateTemplate(bytes) {
  assert.equal(createHash('sha256').update(bytes).digest('hex'), templateSha256, 'Unexpected upstream NSIS template digest');
  let source = bytes.toString('utf8');
  const one = (from, to) => {
    assert.equal(source.split(from).length, 2, 'Missing or repeated upstream anchor: ' + from);
    source = source.replace(from, () => to);
  };
  const range = (start, end, replacement = '') => {
    const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
    assert(i !== -1 && j !== -1 && i < j, 'Missing or misordered upstream anchors: ' + start);
    one(source.slice(i, j), replacement);
  };

  // Do not run an installed release's uninstaller, choose another install location,
  // rewrite an existing Candidate in place, or expose destructive data deletion.
  range('; 4. Custom page to ask user', '; 6. Start menu shortcut page');
  range('; 1. Confirm uninstall page', '!insertmacro MUI_UNPAGE_CONFIRM', '; 1. Confirm uninstall page\n');
  const update = '  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode\n  ${IfNot} ${Errors}\n    StrCpy $UpdateMode 1\n  ${EndIf}';
  assert.equal(source.split(update).length, 3, 'Expected init handlers to parse /UPDATE');
  source = source.replaceAll(update, () => update.replace('StrCpy $UpdateMode 1', '!insertmacro CandidateAbort "Automatic update mode is not supported by this isolated Candidate."'));
  one('Function .onInit\n', protection + '\nFunction .onInit\n');
  range('  !if "${INSTALLMODE}" == "both"\n    !insertmacro MULTIUSER_INIT', 'FunctionEnd\n\n; Sections',
    '\n  !insertmacro CandidatePath "no"\n  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayName"\n' +
    '  ${If} $0 != ""\n    !insertmacro CandidateAbort "Uninstall the existing Candidate before using this setup."\n  ${EndIf}\n');
  const forceClose = '  !insertmacro CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"';
  one('Section Install\n  SetOutPath $INSTDIR', 'Section Install\n  !insertmacro CandidatePath "no"\n  SetOutPath $INSTDIR');
  one(forceClose + '\n\n  ; Copy main executable', '  ; Copy main executable');
  one(forceClose + '\n\n  ; Delete the app directory', validateUninstall + '\n  ; Delete the app directory');
  range('  ; Delete app data without user interaction', 'FunctionEnd\n\n{{#if deep_link_protocols}}');
  range('  ; Delete app data if the checkbox is selected', '  !ifmacrodef NSIS_HOOK_POSTUNINSTALL',
    '  ; Only Candidate install registration is removed; never remove app data.\n' +
    '  DeleteRegKey SHCTX "${MANUPRODUCTKEY}"\n  DeleteRegKey /ifempty SHCTX "${MANUKEY}"\n\n');
  assert(!source.includes('!insertmacro CheckIfAppIsRunning') && !source.includes('RmDir /r "$LOCALAPPDATA'));
  return source;
}
