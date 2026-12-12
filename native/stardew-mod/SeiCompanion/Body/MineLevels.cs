namespace SeiCompanion.Body
{
    /// <summary>
    /// Which entrance map a mine level belongs to. Pure (no game types), so it
    /// is covered by the game-free tests in ../../GridPathTests.
    ///
    /// The game keeps both dungeons in one level counter: the Mines are levels
    /// 1 to 120, the Skull Cavern counts on from 121 with no bottom, and the
    /// Quarry Mine is the single level 77377, entered from the Mountain and
    /// left through the Mines' own entrance.
    /// </summary>
    public static class MineLevels
    {
        public const int MinesBottom = 120;
        public const int QuarryMine = 77377;

        /// <summary>The map a ladder up from this level leads out to.</summary>
        public static string SurfaceFor(int level)
        {
            return level > MinesBottom && level != QuarryMine ? "SkullCave" : "Mine";
        }
    }
}
