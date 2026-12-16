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
다운로드 사이트: https://hongh5982.github.io/SOUND-FOH/ (사이트 파일은 `docs/`)

main에 합칠 때마다 Windows·Mac 빌드가 끝나면 설치 파일이 [Releases](https://github.com/hongh5982/SOUND-FOH/releases)의 `v버전` 릴리스에 올라가요 (`SoundFOH-v…-setup.exe`, `SoundFOH-v…-mac.dmg`). 버전이 같으면 파일만 새 빌드로 바뀌어요. PR 빌드는 지금처럼 **Actions** 탭의 **Artifacts**에서 받아요.

## Mac 버전 (이식 중, 1단계)
- 다운로드 사이트나 Releases에서 `.dmg`를 받습니다. Apple 칩과 Intel Mac 모두 됩니다. macOS 14.2 이상.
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
