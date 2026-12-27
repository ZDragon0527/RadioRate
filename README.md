# 원자력발전소 주변 방사선량 모니터링 웹앱

정적 웹앱(HTML 단일 페이지)과, 공공데이터포털 측정값을 주기적으로 수집해 함께 배포하는 GitHub Actions로 구성됩니다.
인증키는 GitHub Secrets에만 보관되며 페이지 소스·데이터 파일에는 포함되지 않습니다.

## 동작 방식

```
외부 예약 서비스(약 10분 간격) ─ workflow_dispatch 호출 ─→ GitHub Actions (collect 작업)
  (예비: GitHub 자체 예약 1시간 간격)
  └ scripts/fetch-radiation.mjs ── 공공데이터포털 API 호출(인증키: Secrets)
       └ radiation.json ─→ 저장소 `data` 브랜치에 덮어쓰기(커밋 1개 유지)
main에 push(화면 코드 변경) ─→ deploy-site 작업 ─→ index.html · assets를 GitHub Pages에 배포
방문자 브라우저 → index.html(Pages) → raw.githubusercontent.com/…/data/radiation.json 읽기(5분마다 재확인)
```

- 측정값은 **수집된 실측 데이터만** 표시합니다. 시뮬레이션·예시 값은 표시하지 않습니다.
- 어떤 본부의 수집이 실패하면 직전 수집값을 유지합니다. 마지막 수집 성공 후 30분이 지나면 화면 상단에 "수신 지연"과 마지막 수집 시각을 안내합니다.
- 24시간 추이 그래프는 수집할 때마다 쌓이는 본부별 평균값으로 그립니다(배포 직후에는 데이터가 적음).
- 0.30 μSv/h(국내 평시 자연방사선 범위 상한)를 넘는 값은 "평시 범위 초과"로 표시합니다.

## 최초 설정 (저장소 관리자)

1. **인증키 등록**: 저장소 Settings → Secrets and variables → Actions → New repository secret
   - Name: `RADIORATE_SERVICE_KEY`
   - Secret: 공공데이터포털 마이페이지의 일반 인증키(Encoding·Decoding 어느 쪽이든 가능)
2. **Pages 설정**: Settings → Pages → Build and deployment → Source를 **GitHub Actions**로 지정
3. **첫 실행**: Actions 탭 → "방사선량 데이터 수집 및 배포" → Run workflow
4. 실행 로그의 "공공데이터포털 API 수집" 단계에서 본부별 수신 결과를 확인합니다.

## 운영 시 확인할 것

- **수집 주기**: 외부 예약 서비스가 약 10분마다 수집 워크플로를 실행합니다. 설정 방법은 [docs/외부예약_설정안내.md](docs/외부예약_설정안내.md)를 보세요. GitHub 자체 예약(`cron`)은 지연·누락이 잦아 1시간 간격 예비용으로만 둡니다. 재시도 없는 1회 수집은 API 5건, 하루 약 840건(10분 간격 720건 + 예비 120건)입니다. 모든 요청이 최대 3회 시도하면 약 2,520건에 실패 실행의 인증 없는 진단 요청이 추가됩니다. 일일 트래픽 한도는 10,000건입니다.
- **접근 토큰 만료**: 외부 예약에 쓰는 GitHub 토큰이 만료되면 수집이 1시간 간격(예비)으로 떨어지고 화면에 '수신 지연'이 표시됩니다. 만료 전에 새 토큰으로 바꾸세요.
- **수집 실패 알림**: 마지막(3차) 시도까지 5개 본부 모두 실패하면 워크플로가 실패로 표시됩니다(GitHub 알림 메일).
- **새 서버에서 재시도**: 배정된 GitHub 서버가 API에 연결되지 않거나 전 본부 수집에 실패하면, 새 서버를 배정받아 최대 2번 더 시도합니다(2026-12 중순부터 AWS에 배정된 서버 대부분이 API에 연결되지 않음). 1·2차 실패 때는 게시·알림을 하지 않습니다. 동작 확인은 수동 실행에서 `simulate_unreachable`을 1 또는 2로 고르면 됩니다.
- **재시도**: 일시적인 연결 오류·요청 시간 초과·HTTP 429/5xx는 본부당 최대 3회 시도합니다. 요청 제한은 회당 20초이며 재시도 대기는 약 1초·2초(소량의 무작위 지연 추가)입니다. `Retry-After`는 초 또는 HTTP 날짜로 해석하며, 10초를 초과하면 짧게 줄여 재시도하지 않고 다음 예약 실행에 맡깁니다. 인증·XML 오류는 반복 호출하지 않습니다.
- **실패 원인 확인**: 수집 로그에 시도 횟수·소요 시간·중첩 오류 코드가 남습니다. 본부 수집 실패 또는 수집 단계 오류가 있으면 같은 러너에서 인증키 없이 DNS·IPv4·IPv6 연결을 진단합니다. 진단의 HTTP 응답은 인증이나 측정값 검증 결과가 아닙니다. 인증키와 URL 쿼리, HTTP 오류 응답 본문은 로그에 노출하지 않습니다.
- **결과 요약**: Actions 실행의 Summary에서 수집 성공 수, 본부별 마지막 성공 시각(UTC), 직전 값 보존 여부·실패 사유와 Pages 배포 결과를 확인합니다. 전 본부 실패는 직전 값(없으면 빈 목록)을 담은 JSON을 배포한 뒤 실패 알림을 냅니다. 파일 생성 등 예상 밖의 오류는 배포를 중단합니다.
- **측정 데이터와 사이트 배포 분리(2026-11)**: 같은 커밋으로 10분마다 Pages를 다시 배포하면 '성공'으로 끝나도 사이트에 반영되지 않는 일이 반복돼, 측정 데이터는 `data` 브랜치에 올리고 웹·앱이 raw 주소에서 읽도록 바꿨습니다. raw 주소는 CDN이 최대 5분 캐시합니다. 화면을 다시 배포하려면 main에 push하거나 Actions에서 `deploy_site`를 켜고 수동 실행합니다.
- **예약 실행 중지**: 저장소에 일정 기간 활동이 없으면 GitHub가 예약 실행을 멈출 수 있습니다. Actions 탭에서 다시 켜면 됩니다.
- **단위**: 응답 값(`value`)을 μSv/h로 보고 변환 없이 표시합니다(실제 응답 예: `0.093`). 원본 응답은 `data/radiation.json`의 `raw` 필드에 보존됩니다.

## 파일 구성

| 파일 | 설명 |
| --- | --- |
| `index.html` | 웹앱 본문 (Tailwind CSS·Chart.js CDN 사용) |
| `scripts/fetch-radiation.mjs` | API 수집 스크립트 (Node 20+, 외부 패키지 없음) |
| `.github/actions/collect/action.yml` | 수집·게시 1회 시도(1~3차 시도가 함께 사용) |
| `.github/workflows/update-radiation.yml` | 수집(→ `data` 브랜치) + 화면 Pages 배포 워크플로 |
| `assets/hero.jpg`, `assets/icon*.svg/png` | 배너 이미지, 앱 아이콘 |
| `manifest.webmanifest`, `sw.js` | 홈 화면 설치(PWA)용 매니페스트, 오프라인 지원 서비스 워커 |
| `mobile/` | 안드로이드 앱(Capacitor). 공개 웹앱 주소를 여는 앱 |
| `.github/workflows/android-apk.yml` | 안드로이드 APK 빌드 후 GitHub Releases 게시 |

## 휴대폰 앱

- **아이폰**: Safari로 사이트를 열고 공유 → 홈 화면에 추가. (스토어 밖 설치 파일 배포는 Apple 정책상 불가)
- **안드로이드**: [최신 APK 내려받기](https://github.com/ZDragon0527/RadioRate/releases/latest/download/radiorate.apk)
  - 앱은 공개 웹앱(`https://zdragon0527.github.io/RadioRate/`)을 열므로, 웹을 고치면 앱을 다시 배포하지 않아도 반영됩니다.
  - `mobile/` 폴더가 바뀌면 GitHub Actions가 APK를 빌드해 Releases에 올립니다(수동 실행도 가능).
  - 서명 키는 저장소에 두지 않습니다. Secrets에 `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`를 등록해야 서명된 APK가 게시됩니다. 등록 전에는 확인용 디버그 빌드만 만들어집니다.
  - 서명 키를 잃어버리면 기존 설치 앱을 업데이트할 수 없으므로 반드시 따로 백업하세요.

## 로컬 확인

```bash
node --test scripts/fetch-radiation.test.mjs
RADIORATE_SERVICE_KEY='발급받은키' node scripts/fetch-radiation.mjs --out data/radiation.json
python3 -m http.server 8000   # http://localhost:8000
```

`data/`는 배포 시 생성되므로 저장소에는 커밋하지 않습니다(`.gitignore`).
회귀 테스트는 외부 API·인증키 없이 가짜 응답과 임시 XML 파일로 실행하며 PR에서도 Node 22로 검사합니다.
