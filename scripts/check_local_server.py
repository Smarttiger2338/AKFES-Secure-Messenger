"""Run the Mac server checks from Finder or the command line."""

import argparse
import json
from pathlib import Path
import signal
import time
import unittest


TESTS = Path(__file__).resolve().parent / "tests"
QUICK_SUITES = (
    ("Finder 메뉴와 검사 선택", "test_mac_check_menu.py"),
    ("서버 재실행과 관리자 계정 확인", "test_docker_reopen.py"),
    ("친구 접속 주소 보관과 이전 설정 복원", "test_friend_share_state.py"),
    ("검사 환경과 실사용 서버 분리", "test_local_check_isolation.py"),
)


class CheckReport:
    def __init__(self, mode, json_output):
        self.mode = mode
        self.json_output = json_output
        self.started = time.monotonic()
        self.steps = []

    def step(self, name, check):
        if not self.json_output:
            print(f"검사 중 · {name}", flush=True)
        started = time.monotonic()
        entry = {"name": name, "status": "passed"}
        try:
            return check()
        except KeyboardInterrupt:
            entry.update(status="cancelled", detail="검사가 중단됐습니다.")
            raise
        except Exception as exc:
            entry.update(status="failed", detail=str(exc) or type(exc).__name__)
            raise
        finally:
            entry["seconds"] = round(time.monotonic() - started, 3)
            self.steps.append(entry)
            if not self.json_output:
                label = {"passed": "통과", "failed": "실패", "cancelled": "중단"}[entry["status"]]
                print(f"  {label} · {entry['seconds']:.2f}초", flush=True)
                if "detail" in entry:
                    print(f"  {entry['detail']}", flush=True)

    def finish(self, cancelled):
        passed = sum(s["status"] == "passed" for s in self.steps)
        status = "cancelled" if cancelled else "passed" if self.steps and passed == len(self.steps) else "failed"
        seconds = round(time.monotonic() - self.started, 3)
        if self.json_output:
            print(json.dumps({"mode": self.mode, "status": status, "seconds": seconds, "steps": self.steps},
                             ensure_ascii=False))
        else:
            label = {"passed": "검사 완료", "failed": "검사 실패", "cancelled": "검사 중단"}[status]
            print(f"\n{label} · {len(self.steps)}단계 중 {passed}단계 통과 · {seconds:.2f}초", flush=True)
        return {"passed": 0, "failed": 1, "cancelled": 130}[status]


def run_suite(suite, filename):
    result = unittest.TestResult()
    suite.run(result)
    if not result.testsRun:
        raise RuntimeError(f"검사 파일에서 실행할 항목을 찾지 못했습니다. {filename}")
    incomplete = [case.id() for case, _ in result.failures + result.errors + result.skipped]
    incomplete.extend(case.id() for case in result.unexpectedSuccesses)
    if incomplete:
        raise RuntimeError("확인이 필요한 항목  " + ", ".join(incomplete) +
                           f"\n  자세히 보기  python3 -m unittest discover -v -s scripts/tests -p {filename}")


def run_quick(report):
    for label, filename in QUICK_SUITES:
        suite = unittest.TestLoader().discover(str(TESTS), pattern=filename)
        try:
            report(f"{label} ({suite.countTestCases()}건)", lambda: run_suite(suite, filename))
        except RuntimeError:
            # Independent offline checks can still give results when one group fails.
            continue


def main():
    parser = argparse.ArgumentParser(description="AKFES Mac 서버를 검사합니다.")
    parser.add_argument("mode", choices=("quick", "restart"), help="빠른 검사 또는 임시 Docker 서버 재시작 검사")
    parser.add_argument("--json", action="store_true", help="단계별 결과를 JSON으로 출력")
    args = parser.parse_args()
    report = CheckReport(args.mode, args.json)
    cancelled = False
    try:
        if args.mode == "quick":
            run_quick(report.step)
        else:
            from check_local_stack import run_stack_check
            run_stack_check(report.step)
    except KeyboardInterrupt:
        cancelled = True
    except Exception as exc:
        if not any(step["status"] == "failed" for step in report.steps):
            report.steps.append({"name": "검사 준비", "status": "failed", "seconds": 0, "detail": str(exc)})
            if not args.json:
                print(f"검사 준비 실패 · {exc}", flush=True)
    return report.finish(cancelled)


def cancel(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGHUP, cancel)
    signal.signal(signal.SIGTERM, cancel)
    raise SystemExit(main())
