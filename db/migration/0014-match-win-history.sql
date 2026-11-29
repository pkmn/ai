-- Persist per-turn win probability history (`[{"turn":N,"p1":...,"p2":...}]`, Match P1/P2
-- perspective) for Game 1 and Game 2 on completed ladder matches so expanded battle history rows
-- render the same win% chart shown live (jittered/rounded on private-team ladders).
ALTER TABLE matches ADD COLUMN game1_win_history TEXT;
ALTER TABLE matches ADD COLUMN game2_win_history TEXT;
