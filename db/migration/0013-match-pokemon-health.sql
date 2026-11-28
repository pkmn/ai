-- Persist sanitized final party health orbs (`[{"percent":0..100,"color":...}]`) per player per
-- game on completed ladder matches and tournament games so post-match expanded rows show how close
-- each game finished without exposing species, moves, exact max HP, or slot order.
ALTER TABLE matches ADD COLUMN p1_game1_pokemon TEXT;
ALTER TABLE matches ADD COLUMN p1_game2_pokemon TEXT;
ALTER TABLE matches ADD COLUMN p2_game1_pokemon TEXT;
ALTER TABLE matches ADD COLUMN p2_game2_pokemon TEXT;
ALTER TABLE tournament_games ADD COLUMN p1_pokemon TEXT;
ALTER TABLE tournament_games ADD COLUMN p2_pokemon TEXT;
