# LMO 회의록 운영 체크리스트

## LMO Review 시험용 다운로드

빌드만으로 비밀번호가 바뀌지 않는다. 서버에는 해시만 있어 원문을 조회할 수 없다. 분실하면 승인된 운영 담당자가 시험용 다운로드 권한을 재발급한다.

- 공개 가능한 시험용 설치 파일은 영문 대소문자·숫자·`_`·`-` 범위에서 7~64자의 공유 비밀번호를 쓴다. 짧은 공유 비밀번호는 기밀 자료 보호에 쓰지 않는다. 파일 교체 시 기존 `passwordHash`를 유지하고 새 파일의 `sha256`·`bytes`·`etag`·`version`을 함께 갱신한다. 원문은 Git·로그·작업 기록에 남기지 않는다.
- [서버 검증 코드](../deploy/cloudflare/src/reviewTrial.ts)는 비공개 `private/review-test/grant.json`의 `passwordHash`와 입력값의 SHA-256을 비교한다. 해시는 줄바꿈 없는 원문 기준 소문자 16진수 64자리다. `sha256`·`bytes`·`etag`는 승인된 `private/review-test/<sha256>.exe`와 대조한다.
- 다운로드 파일명은 `grant.json`의 `version`(예: `"0.3.3"`, 앞에 `v` 없음)으로 `LMO_Review_<version>_x64-setup.exe`를 만든다. `version`이 없는 기존 권한 파일은 `LMO_Review_x64-setup.exe`로 받는다. 형식이 잘못되면 404로 차단하므로 교체 직후 HEAD 204를 확인한다. 값이 설치 파일의 실제 버전과 같은지는 서버가 확인하지 못하므로 교체할 때 대조한다.
- 새 승인 파일을 등록할 때 동일 EXE의 빌드 기록에서 정식 `version`과 실제 빌드 시각 `generatedAt`(시간대 포함 ISO 8601)을 확인해 `grant.json`에 함께 기록한다. 업로드·게시 시각을 빌드 시각으로 쓰지 않는다. 검증된 파일의 용량·버전·빌드 시각만 조회 응답과 `PC 버전 받기`에 표시한다. 구형 권한 파일에서 빠진 표시는 생략한다. 팝업을 연 사이 버전이나 빌드 시각이 바뀌면 조회를 갱신하고 다시 받도록 안내한다. 설치 파일 본문이나 비밀번호 해시는 조회 응답으로 공개하지 않는다.
- 403이면 비밀번호를 다시 확인한다. 404이면 요청 출처와 권한 파일, 대상 EXE의 일치 여부를 확인한다. 연결 오류나 HTML 응답은 요청 경로와 서비스 상태를 확인한다.
- [팝업 모의 검사](frontend-simulation-testing.md#팝업-회귀-검사)는 실제 접근 권한을 변경하지 않는다. 운영 변경과 실제 파일 검증은 별도 승인 절차를 따른다.

## 공개 다운로드

공개 다운로드가 정상인지 확인하고 장애가 나면 원인을 좁히는 절차다. 공개 전 검사와 운영 전환은 [배포 체크리스트](release-checklist.md), 패키지 구조와 복원 절차는 [데스크톱 업데이트 공개 절차](../deploy/cloudflare/DESKTOP-UPDATES.md)를 따른다.

## 다운로드 확인

| 대상 | 공개 정보 | ZIP 경로의 접두사 | 집계 종류 |
| --- | --- | --- | --- |
| 신규 설치 | [설치 정보](https://barorok.ecomarin.workers.dev/downloads/desktop-install-beta.json) | `/downloads/lmo_audio_install_` | `install` |
| 기존 앱 업데이트 | [업데이트 정보](https://barorok.ecomarin.workers.dev/downloads/desktop-beta.json) | `/downloads/lmo_audio_update_` | `update` |

- [ ] 공개 직후 또는 장애 제보가 들어오면 두 공개 정보가 각각 `200`이고 예상 커밋과 SHA-256을 가리키는지 확인한다. 이어서 ZIP의 `HEAD`가 `200`과 명세서의 크기를 반환하는지, `Range: bytes=0-0` 요청이 `206`과 `Content-Range: bytes 0-0/<전체 크기>`를 반환하는지 확인한다. 현재 공개 상태 점검에는 `corepack pnpm --dir deploy/cloudflare run check:public live`를 쓸 수 있다. 부분 요청은 ZIP 전체의 무결성 검사와 구분한다.
- [ ] 평상시에는 최근 24시간의 `GET` 응답을 신규 설치와 업데이트, 빌드 커밋, HTTP 상태별로 확인한다. `HEAD`는 운영 점검으로 따로 읽는다. `206`은 정상 부분 응답이며, `416`은 요청 범위를 확인한다. 현재 공개 경로의 `404`와 `5xx`는 실제 파일 요청으로 재현한다. 이전 커밋 URL에서만 발생한 `404`는 현재 ZIP 장애와 구분한다.
- [ ] 가용성 알림을 도입하면 두 공개 경로를 각각 검사하고 같은 경로에서 연속 두 번 실패할 때 알린다. 알림에는 대상·시각·HTTP 상태·예상 커밋을 넣는다. 요청이 없는 시간대와 집계 조회 실패는 `0건 오류`로 표시하지 않는다.

## Cloudflare ZIP별 통계

`barorok` Worker의 Analytics Engine 데이터셋 `barorok_desktop_downloads`를 읽기 전용으로 조회한다. 앱이 보내는 항목은 ZIP 종류, `GET`/`HEAD`, 파일명의 빌드 커밋, Worker가 보낸 응답 코드다. 요청 URL 전체, 헤더, IP, 개인 식별자, 회의 자료는 집계 이벤트에 넣지 않는다. 재시도와 부분 요청도 각각 한 건이며, 다운로드 완료·설치·실행 수와 구분한다. Worker 밖에서 발생한 오류나 본문 전송 중단을 확인하려면 공개 경로 검사와 사용자 측 증거를 함께 본다.

Cloudflare [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/)의 `POST /client/v4/accounts/{account_id}/analytics_engine/sql`에 아래 SQL을 본문으로 보낸다. 읽기 권한은 Cloudflare의 Analytics Read를 사용한다. 집계가 표본 추출을 적용하면 `requests`는 추정치다. 비밀값은 문서, 로그, 챗에 붙여 넣지 않는다.

```sql
SELECT index1 AS package_kind,
       blob1 AS method,
       blob2 AS release_commit,
       double1 AS http_status,
       SUM(_sample_interval) AS requests
FROM barorok_desktop_downloads
WHERE timestamp >= NOW() - INTERVAL '1' DAY
GROUP BY index1, blob1, blob2, double1
ORDER BY index1, blob1, blob2, double1
FORMAT JSON
```

**운영 적용 확인 대기 · 2026-12-15.** Worker 소스와 승격 설정에 집계를 추가했다. 승인된 Worker 후보에서 바인딩을 확인하고 운영 반영 후 두 ZIP에 각각 `HEAD`와 1바이트 `GET`을 보낸다. 집계에 두 종류의 `HEAD 200`, `GET 206`이 모두 나타나고 커밋이 공개 정보와 일치하면 적용 확인을 닫는다. 처음 기록이 들어오면 데이터셋이 만들어지므로 기존 트래픽은 이 표로 소급 조회할 수 없다. 이 확인은 과거 전체 Worker 통계나 다른 배포 후보의 결과로 대신하지 않는다.

## 장애 발생 시 AI의 확인 순서

1. **대상을 확정한다.** 신규 설치와 업데이트 중 어느 쪽인지, 현재 공개 경로와 장애 보고 시각이 무엇인지 기록한다. 사용자가 보고한 링크가 있으면 공개 정보의 현재 커밋과 비교한다.
2. **공개 주소에서 재현한다.** 공개 정보 → ZIP `HEAD` → 1바이트 부분 요청 순서로 검사한다. 두 ZIP을 모두 확인하고 최초 실패 단계, HTTP 상태, 전체 크기 또는 `Content-Range`를 비교한다. 본문으로 HTML이 오거나 크기가 다르면 `200`이어도 실패로 분류한다.
3. **서버 증거를 대조한다.** 실패 시각 주변의 ZIP별 통계, Worker 버전과 최근 배포 시각을 확인한다. 공개 정보나 ZIP이 `503`이면 읽기 전용 권한에서 비공개 R2의 해당 객체 존재 여부, 바이트 크기, SHA-256 메타데이터를 공개 정보와 비교한다. R2의 원본 파일을 꺼내거나 서버 상태를 변경할 필요가 있으면 기존 릴리스 절차의 권한 범위를 확인한다.
4. **PC 문제와 서비스 문제를 구분한다.** 두 공개 주소가 모두 정상인데 특정 PC만 실패하면, 해당 PC에서 실패한 단계가 다운로드·압축 해제·업데이트·첫 실행 중 어디인지 확인한다. ZIP 해시, 앱 버전, 오류 문구를 확인하고 필요할 때만 사용자 동의를 받아 최소 진단 로그를 확인한다.
5. **판정하고 재검사한다.** 시각·대상·커밋·응답 코드·재현 결과를 남기고, 확인한 사실과 아직 확인할 원인 후보를 구분한다. 운영 전환·롤백·R2 변경은 기존 승인 절차를 따른다. 복구 뒤 양쪽 공개 정보와 ZIP 응답을 재확인하고 같은 종류의 오류가 줄었는지 점검한다.
