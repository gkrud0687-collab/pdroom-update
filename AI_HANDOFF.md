# 우가우가 (내부 이름 PDRoom, 예전 이름 피디들 방) — 다른 AI에게 수정을 맡길 때 처음 붙여 넣는 설명

> 이 글을 다른 AI(ChatGPT, Gemini 등)에게 소스 zip과 함께 먼저 붙여 넣어 주세요.
> 버전: 배포된 최신 0.3.9 (2026-11-27) · 미배포 작업 브랜치 `dec-pending` (2026-12-02)

## 1. 이 프로그램은 무엇인가요
- 친구 4명이 각자 Windows PC에서 켜는 **바탕화면 캐릭터 앱**입니다. 캐릭터(원숭이 monkey, 흰 족제비 ferret, 해달 otter, 사막여우 fennec)가 화면 아래를 걸어 다닙니다.
- 친구끼리 실시간으로 연결됩니다: 기분 말풍선, 던지기(깡통·똥·번개·물풍선), 장난(뿅망치·콕·간지럼·바나나 껍질·이름표), 종이비행기 쪽지(답장, 닫으면 구겨짐, 꺼져 있을 때 보관), 포춘쿠키(하루 1번), 똥싸기·배부름·인생무상, 방해금지, 숨기기, 자동 실행, 소리 설정, 비밀번호로 두 번째 PC 연결.
- 기술: **Electron 38** (Windows 데스크톱 앱) + **Firebase** (익명 로그인 + Realtime Database). 화면 코드는 esbuild로 묶습니다.

## 2. 폴더 구조
| 파일 / 폴더 | 하는 일 |
|---|---|
| `main.js` | 메인 프로세스. 창 3개(setup 처음 화면, pet 투명 캐릭터 화면, settings 설정), 트레이 메뉴, 설정 파일 저장, 자동 실행 |
| `preload.js` | 화면 코드가 쓰는 `window.api` (메인과 통신) |
| `setup.html` + `src/setup.js` | 처음 실행: 캐릭터 고르기 + 이름, 비밀번호로 다른 PC 로그인 |
| `pet.html` + `src/pet.js` | 화면 전체를 덮는 투명 창. 캐릭터·메뉴·던지기·장난·쪽지·포춘쿠키 전부. CSS 애니메이션도 `pet.html` 안에 있음 |
| `settings.html` + `src/settings.js` | 설정 창 |
| `src/fb.js` | Firebase 연결, 로그인, 경로 함수 `R(room, ...)`, 제한값 `LIMITS` |
| `src/sound.js` | 효과음·캐릭터 목소리 재생 |
| `style.css` | 공통 색(라벤더) |
| `assets/manifest.json` | 캐릭터별 동작 → 그림 파일 매핑 (자동 생성: `scripts/make-manifest.mjs`) |
| `assets/characters/<캐릭터>/` | 캐릭터 그림 (512×512 투명 PNG, 발바닥 y=450) |
| `assets/props/` | 물건 그림 (512×512 투명 PNG) |
| `assets/sounds/` | 효과음 .wav |
| `assets/fortunes/` | 포춘쿠키 문구 50개 → 빌드 때 `src/gen/fortunes.json`으로 변환 |
| `assets/app_icon.png`, `build/icon.ico` | 프로그램 아이콘 |
| `firebase-rules.json` | Firebase Realtime Database 보안 규칙 (콘솔에 붙여 넣어 게시함) |
| `build-config.json` | **Firebase 설정 + 고정 방 코드**. 공유용 zip에는 빠져 있음 (아래 5번) |
| `scripts/` | build(묶기), check-config(설정 확인), set-config(설정 파일 만들기), after-pack(exe 아이콘 넣기) |

## 3. 데이터 구조 (Firebase Realtime Database)
모두 `rooms/{6자리 방 코드}/` 아래에 있습니다.
- `meta` 방 정보, `claims/{캐릭터}` 누가 그 캐릭터를 골랐는지, `members/{uid}` 이름·캐릭터
- `status/{uid}` 기분·숨김·방해금지, `presence/{uid}` 접속 표시, `active/{uid}` 마지막으로 켠 PC
- `inbox/{uid}` 실시간 신호(던지기·장난·쪽지 보냄 등, 60초 지나면 무시). **장난은 전부 이 신호로만 오가서 켜져 있는 친구에게만 보입니다** (사용자가 이렇게 정함)
- `notes/{uid}` 받은 쪽지 (닫을 때 지움), `fortune/{uid}` 오늘의 포춘쿠키
- 🎨 그림 맞추기(0.4.0): `quiz/current` 지금 문제 1개(runTransaction으로만 바꿈), `quiz/guesses/{문제id}` 적은 답, `quiz/hints/{문제id}/{uid}` 본 힌트 수, `quizbox/{uid}/{문제id}` 끝난 문제 보관용 사본(앱이 받으면 이 PC 보관함으로 옮기고 지움)
- 새 경로를 추가하면 `firebase-rules.json`도 고치고 Firebase 콘솔에 다시 게시해야 합니다.

## 4-0. 새 버전 내기 (자동 업데이트, 0.3.0부터)
- 공개 저장소 github.com/gkrud0687-collab/pdroom-update 의 GitHub Actions(`.github/workflows/release.yml`, Windows)가 설치 파일(PDRoom-Setup-x.exe)을 만들어 Releases에 올립니다. 저장소 Secret `BUILD_CONFIG`에 build-config.json 내용이 들어 있어요.
- 순서: `package.json`의 version만 올리기(package-lock.json은 건드리지 말 것) → main에 push → Actions에서 release 워크플로 실행(Run workflow, workflow_dispatch). 태그 push로는 실행하지 않습니다.
- 워크플로는 릴리스를 **draft로 먼저 만들고**, 파일을 다 올린 뒤 공개+latest로 바꿉니다. 빈 릴리스가 latest가 되면 모두 업데이트가 실패하므로(실제로 한 번 발생) 빌드 도중 취소하지 마세요. 취소했다면 빈 릴리스를 바로 지우세요.
- 확인: Releases의 최신 버전에 `latest.yml`, `PDRoom-Setup-x.exe`, `.blockmap` 3개가 있으면 성공.
- 작업표시줄 아이콘·트레이 메뉴의 '업데이트 확인'으로 바로 확인할 수도 있어요(0.3.9부터).
- 앱은 electron-updater로 15초 뒤·30분마다 확인 → 받아 두고 "🎁 새 버전" 압정 종이를 띄움(지금 다시 켜기/나중에). 업데이트 후 첫 실행에 "🎉 업데이트됐어요" 1회.
- **appId(com.pdroom.app), productName(PDRoom), 저장 폴더 이름은 바꾸면 안 됩니다.** 바꾸면 자동 업데이트가 끊기고 캐릭터 선택이 처음부터 다시 나와요. 화면에 보이는 이름(우가우가)만 바꿀 수 있어요.

## 4. 만들기(빌드) 방법 — Windows PC에서
1. Node.js(LTS)를 설치합니다.
2. 소스 폴더에 `build-config.json`을 넣습니다 (따로 보관한 파일).
3. 소스 폴더에서 명령 창을 열고 `npm install` (처음 한 번)
4. 시험 실행: `npm start`
5. 배포 파일 만들기: `npm run dist` → `release/PDRoom-<버전>-win.zip`
6. 버전은 `package.json`의 `"version"`을 올립니다.

## 5. 꼭 지켜야 할 규칙
- **`build-config.json`의 방 코드(`room`)를 바꾸면 안 됩니다.** 바꾸면 친구들이 다른 방에 들어가서 서로 안 보입니다.
- **그림 규격**: 512×512 투명 PNG. 캐릭터 그림은 발바닥이 y=450에 오게. 캐릭터 그림을 바꾸면 `node scripts/make-manifest.mjs`로 manifest를 다시 만듭니다. 원숭이만 파일 이름 규칙이 다릅니다(예: `monkey_can_hit_01.png`, 다른 캐릭터는 `ferret_hit_can_01.png`).
- **화면 효과는 단순하게**: 사용자는 효과가 겹치는 걸 싫어합니다. 맞는 물건은 머리에 닿게, 약 1초. 어지러움 표시·화면 번쩍임은 일부러 뺐습니다.
- **받은 쪽지**는 화면 정가운데에 뜨고 벨처럼 1초 흔들립니다. 닫으면 구겨지며 사라집니다.
- 확성기(📢)는 모두에게, 쪽지는 친구 캐릭터를 눌러 한 명에게. 이름표는 3분 고정. 마우스·키보드 3분 무활동이면 자리비움. "그대로 멈춰라"는 내 화면만 멈춤(config.freeze).
- 캐릭터 위치는 PC마다 따로 계산됩니다(서로 같은 자리에 있지 않음).
- 사용자는 개발자가 아닙니다. 설명은 쉽게, 바꾼 점은 짧게 정리해 주세요.

- **시험은 시험용 방에서만**: build-config의 room을 잠깐 `TESTZ4`로 바꿔 시험하고, 끝나면 반드시 `MSXXJK`로 되돌립니다. 진짜 방(MSXXJK)에 시험 데이터를 쓰지 마세요. build-config.json은 저장소에 올리지 않습니다(.gitignore).
- 사용자는 **바꾸기 전에 캡처 예시를 먼저 보고** 승인한 뒤 배포하는 걸 좋아합니다. 답변엔 [사실]/[추정]/[모름] 표시, 확실한 건 표에, 애매한 건 '확인 필요' 목록에.

## 6. 이미 알려진 한계
- 효과음 일부(뿅망치·물풍선·꽈당 등)는 아직 기존 소리를 돌려 씁니다.
- 바나나·이름표는 앱을 껐다 켜면 사라집니다(의도된 동작).
- Windows 실제 환경에서는 사용자가 직접 확인합니다. 오류 기록은 `%APPDATA%\PDRoom\log.txt`.
- **고치지 말고 인식만(사용자 지시)**: 첫 쪽지 보낼 때 "누구에게 보낼까요?" 창이 잘린 채 멈추는 문제. 지금은 쓰이지 않는 창이라 그대로 둡니다.
- 사막여우 눈은 다른 캐릭터와 달라 보이지만 사용자가 "지금 그대로 두기"로 정했습니다.

## 7. 0.4.0 (12월 묶음, 2026-12-02 배포)
- ① 개별 쪽지는 보낸 사람·받는 사람만 보임 ④ 안 읽은 쪽지·확성기 '🗑️ 모두 지우기'(보관함엔 남음)
- 🎄 크리스마스 꾸미기(12월에만, 각자 PC 날짜 `getMonth()===11`, 설정 '🎄 크리스마스 꾸미기'로 끔 = `config.santa`):
  원숭이·해달 산타모자, 사막여우 귀 밑 호랑가시나무(정면/옆), 족제비 꼬리 리본(정면/옆). 그림 `assets/deco/`, 위치표 `assets/decofit.json`(= `scripts/make_decofit.py`로 생성, 그림마다 [dx, dy, 배율, 'side']). 캐릭터 위 눈(계속) + 가끔 구름(1~3분마다 9초).
- 🎨 그림 맞추기(캐치마인드, 꼬물이 마을 인수인계서 기준): 내 메뉴 '🎨 그림 맞추기' → 확성기 같은 압정 종이(가운데). 한 번에 1문제, 5분, 정답 1~12자, 힌트 2개, 답 1초에 1번·20자, 띄어쓰기·대소문자 무시, 처음 맞힌 1명. 친구 화면 가운데 팝업 [나중에][풀기] → 20초 뒤 🎨 아이콘(남은 시간). 방해금지면 팝업 없이 아이콘만. 맞힌 사람 결과 5초 뒤 닫힘, 문제 낸 사람은 결과가 자동으로 열리고 직접 닫을 때까지 남음. 끝내기(문제 낸 사람)·시간 끝(누구든 먼저 본 앱이 처리).
- 끝난 문제는 모두의 🗂️ 보관함으로(사용자 결정). 결과를 화면에서 못 본 문제(꺼져 있었거나 안 푼 경우)는 '새'로 표시되고 메뉴 보관함 버튼·🗂️ 아이콘에 숫자 배지. 열어 보면 사라짐. 보관함은 이 PC에 20개(쪽지·확성기와 같이).
- 새 경로 `quiz`, `quizbox` 규칙을 Firebase 콘솔에 게시해야 그림 맞추기가 동작(안 하면 문제 내기가 거부됨).
- 확인 방법: Firebase 에뮬레이터(firebase-tools) + 브라우저 2~3개로 문제 내기·오답·힌트·정답·시간 끝·끝내기·늦게 켠 친구 배지까지 확인함(실제 Windows 앱 확인은 사용자).
