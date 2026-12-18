"""Synthetic transcripts shared by offline checks and opt-in local model reviews."""

SAMPLES = ("greeting", "commitment", "count", "agenda", "mixed", "speakers", "conditions", "transition")


def sample_segments(name):
    if name == "greeting":
        return [{"speaker": "A", "text": "바쁘신데 참석해 주셔서 감사합니다. 오늘 발표를 맡은 김민수입니다."}]
    if name == "commitment":
        return [{"speaker": "A", "text": "회의 자료를 공유해 주시겠어요?"},
                {"speaker": "B", "text": "네, 제가 공유하겠습니다. 기한은 아직 정하지 않았습니다."}]
    if name not in SAMPLES:
        raise ValueError(name)
    if name == "transition":
        turns = []
        for i in range(100):
            if i == 8:
                turns.append({"speaker": "B", "text": "네, 확인했습니다."})
                continue
            topic = "도서관 도서 구입" if i < 8 else "체육관 조명 교체"
            text = (f"{topic} 관련 견적서 {i + 1}의 세부 항목을 검토합니다. "
                    "담당 부서에서 전달한 견적 금액을 지난해 지출 내역과 비교한 후 예산 범위에서 가능한지 논의하겠습니다.")
            turns.append({"speaker": "A", "text": text})
        return turns
    segments = []
    for i in range(1, 101):
        label = "했습니다" if name == "count" or (name == "mixed" and i % 2) else "사업"
        speaker = "B" if name == "speakers" and i % 2 else "A"
        detail = "보류합니다." if name == "conditions" and i % 2 else "추가 검토가 필요합니다."
        detail += " 검토 의견과 향후 일정에 대해 추가로 논의할 필요가 있습니다." * 3
        segments.append({"speaker": speaker, "text": f"{i}번 {label}. {detail}"})
    return segments
