# SOUND FOH 측정 앱 (index.html · 데스크톱 앱)

저장소 루트의 `index.html` 한 파일이 룸 튜닝 측정 프로그램입니다(실시간 분석, 스윕 측정, EQ, 룸 모드).
같은 파일을 브라우저에서 그대로 쓰거나, Windows·Mac 데스크톱 앱으로 설치해 쓸 수 있습니다.
데스크톱 앱은 운영체제에 들어 있는 웹 엔진(Windows: WebView2(Edge), Mac: WebKit(Safari))으로 `index.html`을 띄워서
설치 파일이 작습니다(Tauri). 아래 "Sound FOH" Tauri 앱과는 별개의 프로그램입니다.

## 다운로드
GitHub의 **Releases**(`https://github.com/hongh5982/SOUND-FOH/releases/latest`)에서 받습니다.
- **Windows**: 일반 PC는 `SoundFOH-Setup-{버전}-x64.exe`, ARM PC(Snapdragon 등)는 `SoundFOH-Setup-{버전}-arm64.exe`.
  잘 모르겠으면 설정 > 시스템 > 정보의 "시스템 종류"를 보세요("ARM 기반 프로세서"면 arm64).
  설치 위치를 고를 수 있고, 시작 메뉴 바로가기와 바탕 화면 바로가기가 생기며, 설정 > 앱(제어판)에서 제거할 수 있습니다.
  WebView2가 없는 오래된 Windows 10에서는 설치 중에 자동으로 함께 설치됩니다(인터넷 필요).
- **Mac**: `SoundFOH-{버전}-universal.dmg`를 열고 SOUND FOH를 응용 프로그램 폴더로 끌어 넣습니다. Apple 칩과 Intel Mac 모두 됩니다. macOS 12 이상.
  (`…-universal.app.tar.gz`는 자동 업데이트용 파일입니다.)

### 처음 실행할 때 마이크 권한
- **Windows**: 마이크 입력이 안 보이면 설정 > 개인 정보 및 보안 > 마이크에서 "마이크 액세스"와 "데스크톱 앱이 마이크에 액세스하도록 허용"을 켭니다.
- **Mac**: 처음 실행할 때 "마이크에 접근하려고 합니다" 창에서 허용을 누릅니다. 거부했다면 시스템 설정 > 개인정보 보호 및 보안 > 마이크에서 SOUND FOH를 켜고 앱을 다시 실행합니다.

### 서명하지 않은 빌드를 열 때
코드 서명 인증서 없이 만든 빌드는 처음 열 때 경고가 나옵니다.
- **Windows**: "Windows의 PC 보호" 창에서 **추가 정보** → **실행**.
- **Mac**: 처음 열면 막힙니다. 시스템 설정 > 개인정보 보호 및 보안 > 아래쪽 **그래도 열기**를 누르고, 다시 나오는 창에서 열기를 누릅니다.

### 자동 업데이트
- 앱을 켜고 몇 초 뒤 한 번, 그리고 **도움말 > 업데이트 확인**으로 새 버전을 확인합니다. 인터넷이 없으면 조용히 넘어갑니다.
- 새 버전을 백그라운드에서 받은 뒤 "새 버전 준비됨 — 지금 다시 시작 / 나중에"를 묻습니다. 측정 중에 갑자기 재시작되지 않습니다.
  "나중에"를 고르면 다음에 앱을 끌 때 설치됩니다.
- Windows(x64·ARM64)와 Mac 모두 동작합니다. 업데이트 파일은 앱 전용 서명 키로 확인하므로, Apple 개발자 서명이 없는 Mac 빌드도 자동으로 업데이트됩니다.
- 안내 문구와 메뉴는 앱에서 고른 언어(한국어·English)를 따릅니다.

### 데스크톱 앱에서 달라지는 점
- 앱을 켤 때마다 언어 선택 화면과 기능 소개가 다시 나옵니다(브라우저에서 새 탭으로 열 때와 같음). 설정·EQ·보정 값은 그대로 남습니다.
- CSV·WAV 저장 때 "다른 이름으로 저장" 창이 뜹니다.
- 글꼴(IBM Plex Sans KR)이 앱에 들어 있어 인터넷이 없어도 같은 글꼴로 나옵니다. (AI 도우미는 인터넷이 필요합니다.)
- 앱은 한 번만 실행됩니다. 다시 실행하면 이미 열린 창이 앞으로 옵니다.
- Mac에서는 창을 닫아도 앱이 Dock에 남습니다(Dock 아이콘을 누르면 창이 다시 열림). Cmd+Q로 끝냅니다. 창을 닫으면 신호 재생과 마이크는 멈춥니다.

## 웹 버전
설치 없이 `index.html`을 **Chrome** 또는 **Edge**로 직접 열어도 됩니다(파일을 브라우저 창으로 끌어 놓기). 마이크 권한을 물으면 허용하세요.

## 개발자용
필요한 것: Node.js 22, Rust(stable). Windows는 Visual Studio C++ 빌드 도구, Mac은 Xcode 명령줄 도구.
```
npm ci          # 의존성 설치 (package-lock.json 버전 그대로)
npm start       # 데스크톱 앱 실행 (개발 모드: 개발자 도구 사용 가능, 자동 업데이트 꺼짐)
npm run dist    # 지금 OS용 설치 파일을 desktop/src-tauri/target/release/bundle/에 만듦
```
- 구조: `index.html`(앱 전체, 고치지 않음), `desktop/src-tauri/`(앱 본체: `src/lib.rs` 창·메뉴·권한·저장 창,
  `src/updates.rs` 자동 업데이트, `init.js` 페이지에 더하는 글꼴·저장·언어 연결, `tauri.conf.json` 설정),
  `scripts/prepare-desktop.js`(index.html 복사본과 글꼴을 `desktop/web/`에 준비), `scripts/desktop-release.js`(릴리스 파일 이름·latest.json),
  `scripts/make-icons.py`(아이콘 원본), `.github/workflows/desktop-release.yml`(빌드·릴리스).
- 아이콘: `python3 scripts/make-icons.py`(Pillow 필요)로 `desktop/src-tauri/app-icon.png`를 만들고,
  `cd desktop && npx tauri icon src-tauri/app-icon.png`로 크기별 아이콘을 만든 뒤 `icons/`에서 32x32, 128x128, 128x128@2x, icon.icns, icon.ico, icon.png만 남깁니다.
- **릴리스**: 버전 태그를 푸시하면 Actions가 Windows(x64·ARM64)·Mac을 빌드하고 Release를 만들어 모든 파일과 `latest.json`을 올립니다. 버전은 태그에서 가져옵니다.
  ```
  git tag v1.0.1
  git push origin v1.0.1
  ```
  Actions 탭에서 "데스크톱 앱 빌드·릴리스"를 수동 실행하면 Release 없이 Artifacts로만 받을 수 있습니다.
- **업데이트 서명 키(자동 업데이트에 필요, 한 번만)**: 자기 PC에서
  ```
  npx tauri signer generate -w ~/.tauri/soundfoh.key
  ```
  를 실행해 비밀번호를 정하고, 저장소 Settings > Secrets and variables > Actions에
  - Secrets: `TAURI_SIGNING_PRIVATE_KEY`(`soundfoh.key` 파일 내용), `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`(비밀번호)
  - Variables: `TAURI_UPDATER_PUBKEY`(`soundfoh.key.pub` 파일 내용)

  을 넣습니다. 키 파일과 비밀번호는 따로 백업해 두세요. 잃어버리면 이미 설치된 앱에 업데이트를 보낼 수 없습니다.
  키가 없으면 업데이트가 꺼진 채로 빌드됩니다.
- **코드 서명 시크릿**(모두 선택 사항):
  - macOS (다섯 개 모두 있으면 Developer ID 서명 + 공증): `CSC_LINK`(Developer ID Application .p12, base64),
    `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. 없으면 ad-hoc 서명.
  - Windows: `WIN_CSC_LINK`(.pfx, base64), `WIN_CSC_KEY_PASSWORD`. 없으면 서명하지 않음.
- 자동 업데이트는 저장소가 공개(public)여야 동작합니다.

---

# Sound FOH

초보자를 위한 스피커 측정·자동 튜닝 프로그램 (Windows, Mac은 이식 중).

## 지금 되는 것 (6단계까지)
- 처음 화면과 초기 설정 화면, 실제 PC의 출력·입력 장치 목록
- 출력 장치 화면의 "테스트 음 듣기" (핑크 노이즈, 왼쪽 → 오른쪽)
- 입력 장치 화면과 소리 크기 화면의 실제 마이크 미터
- 소리 크기 화면의 "테스트 신호 재생" (양쪽 스피커, 측정과 같은 크기)
- 자동 측정: 방 소음 → L → R → L+R 스윕을 한 번에 재생하며 녹음, 주파수 응답과 도착 시간 계산
- 신뢰도 확인: 소리 크기, 찌그러짐, 방 소음 대비 신호 크기를 실제 값으로 판정
- 결과 요약과 자세히 보기(주파수, 위상, 임펄스, 잔향)를 실제 측정으로 계산 (`ui/analysis.js`)
- 측정 결과 숫자는 `%APPDATA%\com.sfoh.app\measurements\`에 JSON으로 저장
- 설치 파일이 Equalizer APO 1.4.2(공식 파일 그대로)를 조용히 함께 설치 (이미 있으면 건너뜀)
- 출력 장치를 고르면 그 장치에 Equalizer APO를 켬 (Windows 관리자 허락 1번, 오디오 서비스 재시작)
- 자동 튜닝 (`ui/tune.js`): L/R 따로 부푼 대역 컷(최대 -12 dB, 채널당 6개), 넓게 빈 곳만 +3 dB 이하로 올림(방 때문에 빈 곳은 안 올림), L/R 볼륨과 도착 시간 맞춤. 계산 → 적용 → 확인 측정을 최대 3번
- 보정은 Equalizer APO 설정 폴더의 `soundfoh.txt`에만 쓰고, `config.txt`에는 `Include: soundfoh.txt` 한 줄만 더함. 측정할 때는 이 파일을 비움
- 프로필은 `%APPDATA%\com.sfoh.app\profiles.json`에 저장, 프로필을 바꾸면 보정도 바뀜
- 튜닝 첫 회에 소리가 실제로 바뀌었는지 확인하고, 안 바뀌면 Equalizer APO 연결 방식(SFX/EFX, SFX/MFX, LFX/GFX)을 바꿔 다시 확인
- 음악 EQ: 바꾸는 즉시 `soundfoh.txt`에 반영 (스피커 보정 뒤에 더함). 자동 음량 조절은 하지 않아요. "끄고 비교하기"는 음악 EQ만, 보정 스위치는 보정만 끔
- 메인 메뉴의 "측정 결과"와 프로필의 "결과 보기"로 그 프로필의 측정 결과(주파수·위상·임펄스·잔향)를 다시 볼 수 있음. 측정값은 프로필과 함께 저장
- 자동 튜닝: 깎은 필터 때문에 옆에 3dB 넘는 골이 생기지 않게 필터 위치·폭·깊이를 다듬음. 2kHz 위는 3dB 넘게 튀는 곳만 최대 -3dB까지 깎음 (실제 측정에서 이 대역은 개선이 없었음)
- 개발자 모드 (최종 버전 전까지): 시작 화면에서 로고를 5번 누르면 켜고 꺼져요. 켜면 측정 준비 화면에 "개발자: 측정 건너뛰기"가 나와요. 누르면 `ui/dev-meas.js`에 들어 있는 저장된 측정값으로 바로 결과를 보여 주고, 튜닝 확인도 새 측정 없이 측정값에 보정을 더한 예측으로 해요. 최종 버전에서는 이 파일과 버튼을 지워요
- 설정(마이크 종류·모델, 출력·입력 장치 이름, 입력 채널, 출력 크기)은 `setup.json`에 저장. 프로필이 있으면 켤 때 바로 메인 메뉴로 감. 저장된 장치가 없으면 "새로 측정해서 만들기"가 장치 고르는 화면부터 시작
- 음악 EQ, 고른 프리셋, 내 프리셋은 `%APPDATA%\com.sfoh.app\eq.json`에 저장

Equalizer APO 연결은 실제 Windows에서만 확인할 수 있습니다.

## 설치 파일 받기
GitHub의 **Actions** 탭 → 가장 최근 "Windows 설치 파일 만들기" 실행 → 아래 **Artifacts**의 `SoundFOH-windows-installer`를 내려받아 압축을 풀고 `.exe`를 실행하세요.

## Mac 버전 (이식 중, 1단계)
- GitHub의 **Actions** 탭 → "Mac 설치 파일 만들기" → **Artifacts**의 `SoundFOH-mac-v…`에서 `.dmg`를 받습니다. Apple 칩과 Intel Mac 모두 됩니다. macOS 14.2 이상.
- 아직 Apple 개발자 서명이 없어서 처음 열 때 막힙니다. 시스템 설정 → 개인정보 보호 및 보안 → 아래쪽 "그래도 열기"를 누르세요.
- 보정(2단계): Windows의 Equalizer APO 대신 Sound FOH의 보정 엔진(`src-tauri/src/mac_eq.rs`, `src-tauri/macos/tap.m`)이 Core Audio 프로세스 탭으로 모든 앱의 소리를 받아 보정한 뒤 고른 스피커로 내보냅니다. 엔진은 같은 앱을 `--eq-engine`으로 띄운 백그라운드 프로세스이고, 로그인할 때 launchd(`~/Library/LaunchAgents/com.sfoh.eqengine.plist`)가 켭니다. 보정 글 형식은 Windows와 같고 `~/Library/Application Support/com.sfoh.app/soundfoh.txt`에 씁니다. Mac의 소리 출력이 고른 스피커일 때만 동작하고, 다른 출력(이어폰 등)은 건드리지 않습니다. 처음 한 번 "시스템 오디오 녹음" 허락이 필요합니다.
- Mac 전용 설정: `src-tauri/tauri.macos.conf.json`, 허락 창 문구: `src-tauri/Info.plist`.

## 구조
- `ui/` 화면 (HTML/JS, three.js 3D 방). `bridge.js`가 화면을 실제 오디오 엔진에 연결합니다.
- `ui/dsp.js` 측정 계산 (스윕, 디컨볼루션, 주파수 응답). `ui/analysis.js` 문제 찾기. `ui/tune.js` 자동 튜닝 계산.
- `src-tauri/` 앱 본체 (Rust, Tauri 2). `src/audio.rs`가 장치 목록, 테스트 신호, 마이크 미터, 측정 재생·녹음을, `src/eapo.rs`가 Equalizer APO 연결을 담당합니다.
- `src-tauri/windows/hooks.nsh` 설치 파일에서 Equalizer APO를 함께 설치하는 부분.

## 개발
```
npm install
npx tauri dev
```

## 크레딧
3D 모델 (CC BY 4.0, 크기와 방향을 조정함): Speaker Black Secondary (Orfeas41), Human head (ADAMA), Microphone (AlexC3D) — Sketchfab.
three.js (MIT).
Equalizer APO (GNU GPL v2, https://sourceforge.net/projects/equalizerapo/) — 바꾸지 않고 함께 설치합니다.
