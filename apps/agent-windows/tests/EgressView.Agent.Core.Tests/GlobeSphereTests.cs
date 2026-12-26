using EgressView.Agent.Core;

/// The geometry of the globe turned by the graphics card (P3-221).
internal static class GlobeSphereTests
{
    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"FAILED: {message}");
    }

    internal static void Run()
    {
        bool Near(double a, double b) => Math.Abs(a - b) < 1e-9;
        var east = GlobeDirection.At(0, 90);
        Assert(Near(east.X, 1) && Near(east.Y, 0) && Near(east.Z, 0) && Near(GlobeDirection.At(90, 45).Y, 1),
            "90° east is to the right of 0°, and the north pole is up");

        // Every place is in the middle part of exactly one picture, and right
        // and up in it are never mirrored.
        foreach (var (latitude, longitude) in new[] { (35.68, 139.69), (-33.87, 151.21), (37.77, -122.42), (80.0, 10.0), (-85.0, -60.0), (5.0, 179.9) })
        {
            var here = GlobeDirection.At(latitude, longitude);
            var next = GlobeDirection.At(latitude + 0.5, longitude);
            var showing = GlobeFace.All.Count(face => face.Runs([here, next]) is [var run, ..] && Math.Abs(run[0].X) <= 1 && Math.Abs(run[0].Y) <= 1);
            Assert(showing == 1, $"{latitude}/{longitude} is on one picture, not {showing}");
        }
        foreach (var face in GlobeFace.All)
        {
            double x = face.Right.Y * face.Up.Z - face.Right.Z * face.Up.Y, y = face.Right.Z * face.Up.X - face.Right.X * face.Up.Z, z = face.Right.X * face.Up.Y - face.Right.Y * face.Up.X;
            Assert(Near(x, face.Out.X) && Near(y, face.Out.Y) && Near(z, face.Out.Z), "a picture seen from outside is not mirrored");
        }

        // A country across the edge of a picture is cut along the edge, and
        // the two parts together are the whole. The drawing closed such an
        // outline with a straight line and lost the rest.
        GlobeDirection[] across = GlobeOutline.Along([(10, 30), (10, 60), (30, 60), (30, 30), (10, 30)]);
        var parts = GlobeFace.All.Select(face => face.Clip(across)).Where(part => part.Count > 0).ToArray();
        Assert(parts.Length == 2 && parts.All(part => part.All(p => Math.Abs(p.X) <= 1.03 && Math.Abs(p.Y) <= 1.03)),
            "an outline across two pictures is in both, within their edges");
        Assert(GlobeFace.All[1].Clip(GlobeOutline.Along([(-10, -10), (-10, 10), (10, 10), (-10, -10)])).Count == 0, "a country behind a picture is not on it");

        Assert(GlobeOutline.Along([(0, 0), (0, 30)]).Length == 12 && GlobeOutline.Along([(0, 179), (0, -179)]).Length == 2,
            "a long step follows the globe, and crossing the date line is not a trip round it");

        GlobePoint Place(double latitude, long connections) => new(latitude, 10, "XX", null, connections, 0);
        GlobePoint[] month = [Place(1, 900), Place(2, 50), Place(3, 7), Place(4, 1)];
        var (ordered, recent) = GlobeLastHour.Order(month, [Place(3, 2), Place(1, 4), Place(9, 1)]);
        Assert(recent == 2 && ordered.Select(point => point.Latitude).SequenceEqual([2d, 4d, 1d, 3d]) && ordered[2].Connections == 900,
            "the places of the last hour come last, with the whole period's count, and one not on the globe adds none");
        Assert(GlobeLastHour.Order(month, []) is { Recent: 0, Points.Count: 4 }, "an hour without traffic makes none recent");
        Assert(!GlobeLastHour.Applies(60) && GlobeLastHour.Applies(1440), "an hour chosen has no last hour to set apart");

        var rim = new GlobeRim();
        Assert(!rim.Stretches().Any(), "nothing behind the globe draws nothing");
        rim.Add(0, Math.PI / 2);
        rim.Add(Math.PI / 2, -Math.PI / 4);
        Assert(rim.Stretches().SequenceEqual([(0, 22, 1), (22, 45, 2)]) || rim.Stretches().SequenceEqual([(0, 23, 1), (23, 45, 2)]),
            "two routes behind the same stretch are counted, whichever way each runs");
        rim.Clear();
        rim.Add(-Math.PI / 4, Math.PI / 2);
        Assert(rim.Stretches().Sum(stretch => (stretch.To - stretch.From) * stretch.Routes) is >= 44 and <= 46 && rim.Stretches().First().From == 0 && rim.Stretches().Last().To == GlobeRim.Bins,
            "a stretch across the start of the circle is kept on both sides of it");
        // A route going out of sight to the right, a quarter turn of it behind.
        GlobeDirection[] leaving = [GlobeDirection.At(0, 0), GlobeDirection.At(0, 60), GlobeDirection.At(0, 120), GlobeDirection.At(30, 170)];
        rim.Clear();
        rim.AddBehind(leaving);
        Assert(rim.Stretches().Any(), "the part behind the globe is counted along the rim");
        GlobeRim.HoldAtRim(leaving);
        Assert(leaving[1] == GlobeDirection.At(0, 60) && leaving[2] == leaving[3] && Near(leaving[2].X, 1) && Near(leaving[2].Z, 0),
            "what is behind the globe is held where the route goes out of sight, exactly on the rim");
        GlobeDirection[] hidden = [GlobeDirection.At(0, 120), GlobeDirection.At(0, 150)];
        GlobeRim.HoldAtRim(hidden);
        Assert(hidden[0] == hidden[1], "a route wholly behind the globe draws nothing on this side");
        Assert(Near(GlobeRim.Opacity(1, 0.12), 0.12) && Near(GlobeRim.Opacity(2, 0.12), 1 - 0.88 * 0.88), "routes on top of each other look like that many lines did");
    }
}
