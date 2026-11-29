-- CreateTable
CREATE TABLE "club_ratings" (
    "team_id" TEXT NOT NULL,
    "ball_type" TEXT NOT NULL,
    "rating" DOUBLE PRECISION NOT NULL,
    "played" INTEGER NOT NULL,
    "wins" INTEGER NOT NULL,
    "losses" INTEGER NOT NULL,
    "ties" INTEGER NOT NULL,
    "last_played_at" TIMESTAMPTZ NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "club_ratings_pkey" PRIMARY KEY ("team_id","ball_type")
);

-- CreateTable
CREATE TABLE "club_rating_changes" (
    "id" TEXT NOT NULL,
    "team_id" TEXT NOT NULL,
    "ball_type" TEXT NOT NULL,
    "match_id" TEXT NOT NULL,
    "before" DOUBLE PRECISION NOT NULL,
    "after" DOUBLE PRECISION NOT NULL,
    "at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "club_rating_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "club_ratings_ball_type_rating_idx" ON "club_ratings"("ball_type", "rating");

-- CreateIndex
CREATE INDEX "club_rating_changes_team_id_ball_type_at_idx" ON "club_rating_changes"("team_id", "ball_type", "at");

-- CreateIndex
CREATE INDEX "club_rating_changes_match_id_idx" ON "club_rating_changes"("match_id");
