# Code map: which files make up what you see

Start here when you know the screen but not the file. Pages are in
`frontend/src/pages/`, components in `frontend/src/components/`, routers in
`backend/routers/` (all under `/api`), services in `backend/services/`.
`backend/tests/test_code_map.py` fails when a file named here is gone, or when a
page or router is missing here.

## The five menus

| Menu | Page | Components and hooks | Routers | Services |
|---|---|---|---|---|
| **Map** `/map/:slug` | `MapPage.tsx` | `map/`, `sheets/`, `sun/`, `useMapData.ts`, `useMapInteraction.ts`, `useSunVisualization.ts` | `maps.py`, `objects.py`, `ground_zones.py`, `plant_care.py`, `spots.py`, `warnings.py` | `garden_care.py`, `garden_biodiversity.py`, `warnings.py` |
| **Plants** `/plants` | `Plants.tsx` | `plants/`, `discoveries/`, `usePlantFilters.ts` | `plants.py`, `care.py`, `discoveries.py`, `alerts.py` | `care_profile.py` |
| **Calendar** `/calendar` | `PlanningCalendarPage.tsx` | everything in `pages/calendar/` | `calendar.py`, `care.py` | `weather_task_service.py`, `calendar_grouping.py`, `care_sessions.py`, `water_pressure.py` |
| **Atlas** `/atlas` | `AtlasPage.tsx`, `AtlasGardenPage.tsx` | `MapView.tsx` | `atlas.py` | `garden_biodiversity.py`, `streek.py` |
| **Settings** `/settings` | `Settings.tsx` | panels in `pages/settings/` | `auth.py`, `household.py`, `users.py`, `care_rhythm.py`, `calendar_subscription.py`, `outlook.py`, `notifications.py`, `integrations.py`, `export.py` | `account_deletion.py`, `outlook_sync.py`, `push.py`, `digest.py` |

## Screens behind them

| Screen | Page | Routers | Services |
|---|---|---|---|
| One plant `/plants/:id` | `PlantDetail.tsx`, `EditPlant.tsx`; components in `plant/` | `plants.py`, `plant_photos.py`, `species.py` | `scheduling.py`, `thumbnails.py`, `species_knowledge.py` |
| Add a plant | `AddPlant.tsx`; components in `add/` | `plants.py`, `species.py`, `locations.py` | `plant_suggestions.py` |
| Identify a plant | `IdentifyPlant.tsx`, `DiscoveryCard.tsx`; components in `identify/` | `plant_id.py`, `weed_catalog.py`, `weed_sightings.py` | `bioclip_id.py`, `plant_id.py`, `user_refs.py` |
| Photo round, field journal, care log | `PhotoRound.tsx`, `FieldJournalPage.tsx`, `LogboekPage.tsx` | `plant_photos.py`, `discoveries.py`, `care.py` | `photo_check.py` |
| Layout editor, map settings | `LayoutEditorPage.tsx`, `MapSettingsPage.tsx`; components in `editor/`, `useEditorState.ts` (edits, undo), `useObjectEdits.ts` (pots and furniture), `utils/layoutSaves.ts` (save queue) | `maps.py`, `objects.py` | `svg_renderer.py`, `geocode.py` |
| Stekkie (assistant) and bug report | `HelpAssistant.tsx` | `chat.py`, `bug_report.py` | `plant_reader.py`, `feedback_composer.py` |
| Sign-in and public pages | `LoginPage.tsx`, `ResetPasswordPage.tsx`, `DemoGardenPage.tsx`, `OutlookConnectedPage.tsx` | `auth.py`, `share.py` | `rate_limit.py`, `email.py` |
| Games and learning | `GameHostPage.tsx`, `GameJoinPage.tsx`, `GamePlayerPage.tsx`, `StudyPage.tsx` | `game.py`, `quiz.py`, `study.py` | `game_matching.py` |
| Admin | `AdminPage.tsx` | `admin_panel.py`, `admin.py`, `icons.py`, `icon_generator.py`, `watchdog.py` | `job_runner.py`, `admin_audit.py` |
| Jaarquiz | `frontend/public/jaarquiz/index.html` | `jaarquiz.py` | |

`MapsListPage.tsx` is not reachable: `/maps` redirects to the last map.

## Changes that cut across screens

| You want to change | Look at |
|---|---|
| When care is due | `scheduling.py`, `rain_credit.py`, `care_rhythm.py` |
| A care type | `care_types.py`, the single source of truth |
| The agenda feed or the Outlook link | `calendar_ics.py`, `calendar_feed_cache.py`, `outlook_sync.py`, `outlook_graph.py` |
| Weather | `environment.py`, `weather_forecast.py`; router `weather.py` |
| Data shared by all pages | `useFloreren.ts`, `deviceCache.ts` |
| Any request to the backend | `client.ts` in `frontend/src/api/` |
| Texts on screen | `translations.ts`, `nl.ts`, `en.ts`: all three together |
| Scroll position and page changes | `useScrollMemory.ts`, `App.tsx` |
| SQL behaviour | `db_adapter.py`, `db_transactions.py` |

## Size

Split a file when you work on it anyway, along the parts a person sees (the
card, the filters, the bar), into that screen's component folder. Don't move
files only to tidy up: it hides history and collides with other agents' work.
Never define a component inside another component. React then rebuilds it on
every render, which made the plant search slow.
