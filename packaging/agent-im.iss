; Agent IM server installer (Inno Setup 6)
;
; Upgrade-safe by design:
;   - stable AppId and UsePreviousAppDir: upgrades reuse the existing install dir
;   - app\data is never shipped in the package and is never removed by the uninstaller
;   - Node is required when the server package was built with --no-node; missing
;     Node is reported before any files are written
;
; Build the server package first:
;   node scripts/package-server.mjs --out dist/server-final --no-node
; Compile:
;   ISCC.exe /DServerDir=..\dist\server-final /DMyAppVersion=0.1.0 ^
;     /DMyAppVersionNumeric=0.1.0.0 packaging\agent-im.iss
; Add /DWithNode=1 for a package that bundles runtime\node.exe.
; Or use scripts\package-installer.ps1, which detects the package, version, and Node.

#ifndef ServerDir
  #define ServerDir "..\dist\server-final"
#endif
#ifndef MyAppVersion
  #define MyAppVersion "0.1.0"
#endif
#ifndef MyAppVersionNumeric
  #define MyAppVersionNumeric "0.1.0.0"
#endif
; Define WithNode only when the server package contains runtime\node.exe.
; Without it, setup requires Node on PATH (the default --no-node build).

#define MyAppName "Agent IM"
#define MyAppPublisher "Agent IM"

[Setup]
AppId={{7B2F0D8E-4A1B-4C7E-9F6A-1234567890AB}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\Agent IM
DefaultGroupName=Agent IM
DisableProgramGroupPage=yes
DisableDirPage=auto
UsePreviousAppDir=yes
UsePreviousGroup=yes
UsePreviousTasks=yes
UsePreviousSetupType=yes
OutputDir=..\dist
OutputBaseFilename=agent-im-server-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
PrivilegesRequired=admin
; Allow a no-UAC per-user install (e.g. /CURRENTUSER) when Program Files is not writable.
PrivilegesRequiredOverridesAllowed=commandline dialog
UninstallDisplayIcon={app}\start.cmd
UninstallDisplayName={#MyAppName} {#MyAppVersion}
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} server installer
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}
VersionInfoVersion={#MyAppVersionNumeric}

[Files]
Source: "{#ServerDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Dirs]
; state/auth/secrets/agents live here. Keep the directory even on uninstall so an
; upgrade or reinstall can reuse it and so an accidental uninstall does not lose data.
Name: "{app}\app\data"; Flags: uninsneveruninstall

[Icons]
Name: "{autoprograms}\Agent IM"; Filename: "{app}\start.cmd"; WorkingDir: "{app}"
Name: "{autodesktop}\Agent IM"; Filename: "{app}\start.cmd"; WorkingDir: "{app}"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "快捷方式:"

[Run]
; skipifsilent keeps automated installs from opening Notepad.
Filename: "{app}\README.txt"; Description: "查看部署说明"; Flags: postinstall shellexec nowait skipifsilent

[Code]
const
  NodeMajorMinimum = 20;
  NodeMajorVerified = 24;

function FindNodeExe(): String;
var
  Remaining, Entry, Candidate: String;
  P: Integer;
begin
  Result := '';
  Remaining := GetEnv('PATH');
  while Remaining <> '' do
  begin
    P := Pos(';', Remaining);
    if P > 0 then
    begin
      Entry := Copy(Remaining, 1, P - 1);
      Remaining := Copy(Remaining, P + 1, Length(Remaining));
    end
    else
    begin
      Entry := Remaining;
      Remaining := '';
    end;
    Entry := RemoveQuotes(Trim(Entry));
    if Entry <> '' then
    begin
      Candidate := AddBackslash(Entry) + 'node.exe';
      if FileExists(Candidate) then
      begin
        Result := Candidate;
        Exit;
      end;
    end;
  end;
  Candidate := ExpandConstant('{pf}\nodejs\node.exe');
  if FileExists(Candidate) then
    Result := Candidate;
end;

function NodeMajorVersion(const NodeExe: String): Integer;
var
  TmpFile, Text, Cmd: String;
  ResultCode: Integer;
  Lines: TArrayOfString;
  P: Integer;
begin
  Result := 0;
  TmpFile := ExpandConstant('{tmp}\agent-im-node-version.txt');
  DeleteFile(TmpFile);
  Cmd := '/C ""' + NodeExe + '" --version > "' + TmpFile + '""';
  if not Exec(ExpandConstant('{cmd}'), Cmd, '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    Exit;
  if (ResultCode <> 0) or (not LoadStringsFromFile(TmpFile, Lines)) or (GetArrayLength(Lines) = 0) then
    Exit;
  Text := Trim(Lines[0]);
  if (Length(Text) > 0) and ((Text[1] = 'v') or (Text[1] = 'V')) then
    Delete(Text, 1, 1);
  P := Pos('.', Text);
  if P > 0 then
    Text := Copy(Text, 1, P - 1);
  Result := StrToIntDef(Text, 0);
end;

function InitializeSetup(): Boolean;
var
  NodeExe: String;
  Major: Integer;
begin
  Result := True;
  #ifndef WithNode
  NodeExe := FindNodeExe();
  if NodeExe = '' then
  begin
    SuppressibleMsgBox(
      '未找到 Node.js。这个安装包不包含 Node 运行时（--no-node 构建）。' + #13#10#13#10 +
      '请先安装 Node.js 24.x 并勾选 Add to PATH，然后重新运行安装程序；' + #13#10 +
      '或改用带 runtime\node.exe 的安装包。',
      mbError, MB_OK, IDOK);
    Result := False;
    Exit;
  end;
  Major := NodeMajorVersion(NodeExe);
  if (Major > 0) and (Major < NodeMajorMinimum) then
  begin
    SuppressibleMsgBox(
      Format('检测到的 Node.js 版本过旧（v%d）。Agent IM 需要 Node.js 20 以上，推荐 24.x。' + #13#10#13#10 +
        '请升级 Node.js 后重新运行安装程序。', [Major]),
      mbError, MB_OK, IDOK);
    Result := False;
    Exit;
  end;
  if (Major > 0) and (Major < NodeMajorVerified) then
    SuppressibleMsgBox(
      Format('检测到 Node.js v%d。Agent IM 当前只在 Node.js 24.x 上验证过；可以继续，' + #13#10 +
        '但若启动失败请先升级到 Node.js 24。', [Major]),
      mbInformation, MB_OK, IDOK);
  #endif
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    if not FileExists(ExpandConstant('{app}\app\server.mjs')) then
      SuppressibleMsgBox('安装不完整：缺少 app\server.mjs。请用干净的 server-final 包重新编译安装器。',
        mbError, MB_OK, IDOK);
    if not FileExists(ExpandConstant('{app}\start.cmd')) then
      SuppressibleMsgBox('安装不完整：缺少 start.cmd。',
        mbError, MB_OK, IDOK);
    if not DirExists(ExpandConstant('{app}\app\data')) then
      SuppressibleMsgBox('未能创建 app\data 目录。启动前请手动创建，并从旧实例复制数据。',
        mbInformation, MB_OK, IDOK);
    #ifdef WithNode
    if not FileExists(ExpandConstant('{app}\runtime\node.exe')) then
      SuppressibleMsgBox('安装包声明内置 Node，但缺少 runtime\node.exe。请改用 no-node 包并预装 Node.js 24。',
        mbError, MB_OK, IDOK);
    #endif
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{app}\app\data');
    if DirExists(DataDir) then
      SuppressibleMsgBox(
        'Agent IM 已卸载。app\data 已保留（包含 state/auth/secrets 和 Matrix token），' + #13#10 +
        '卸载程序不会删除它。如确认不再需要，请手动删除：' + #13#10 + DataDir,
        mbInformation, MB_OK, IDOK);
  end;
end;
