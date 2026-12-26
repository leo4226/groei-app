"""`generate_thresholds` and the reasoning-model token budget.

The same mistake as in test_species_name_generation.py: a budget sized to the
answer, spent on thinking, so the plant silently kept the 7-day default.
"""
import json
import logging
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import threshold_service

THRESHOLDS = {
    "drought_mm_per_week": 10, "waterlog_mm_per_week": 60, "min_temp_c": -10.0,
    "max_temp_c": 35.0, "bring_inside_below_c": None, "fertilise_months": [4, 5],
    "fertilise_tip": "Compost in april", "fertilise_tip_en": "Compost in April",
    "water_interval_days": 10,
}


def _client(*choices):
    responses = [
        MagicMock(status_code=200, json=MagicMock(return_value={"choices": [choice]}))
        for choice in choices
    ]
    client = MagicMock(post=AsyncMock(side_effect=responses))
    ctx = MagicMock(__aenter__=AsyncMock(return_value=client), __aexit__=AsyncMock(return_value=False))
    return ctx, client


@pytest.mark.asyncio
async def test_asks_for_a_budget_a_reasoning_model_can_think_within():
    ctx, client = _client({"message": {"content": json.dumps(THRESHOLDS)}, "finish_reason": "stop"})
    with patch("threshold_service.LLM_API_KEY", "test"), \
         patch("threshold_service.httpx.AsyncClient", return_value=ctx):
        assert await threshold_service.generate_thresholds("Roos", "Rosa canina") == THRESHOLDS
    assert client.post.call_args.kwargs["json"]["max_tokens"] >= 4000


@pytest.mark.asyncio
async def test_a_cut_off_answer_is_logged_and_tried_once_more(caplog):
    ctx, client = _client(
        {"message": {"content": None}, "finish_reason": "length"},
        {"message": {"content": json.dumps(THRESHOLDS)}, "finish_reason": "stop"},
    )
    with caplog.at_level(logging.WARNING), \
         patch("threshold_service.LLM_API_KEY", "test"), \
         patch("threshold_service.httpx.AsyncClient", return_value=ctx):
        assert await threshold_service.generate_thresholds("Roos", None) == THRESHOLDS
    assert client.post.await_count == 2
    assert "cut off" in caplog.text
