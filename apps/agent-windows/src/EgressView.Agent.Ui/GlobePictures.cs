using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Media.Media3D;
using EgressView.Agent.Core;
using Color = System.Windows.Media.Color;
using Pen = System.Windows.Media.Pen;
using Point = System.Windows.Point;

namespace EgressView.Agent.Ui;

/// The globe's map as six pictures, each on its part of a sphere (P3-221).
internal sealed record GlobePictures(GlobePictures.Request For, IReadOnlyList<GeometryModel3D> Faces)
{
    /// Everything the pictures depend on. Equal requests, equal pictures.
    internal sealed record Request(double Radius, double Scale, Color Accent, Color Stroke, Color Surface, string Visited)
    {
        internal bool SameColours(Request other) => Accent == other.Accent && Stroke == other.Stroke && Surface == other.Surface;
    }

    /// Pixels in a picture for each on screen where it faces the reader. More
    /// than one, because the card blends neighbouring pixels as the globe
    /// turns, and at one for one that thins the lines.
    private const double Detail = 1.5;
    /// What blending still takes from a line, given back.
    private const double LineWidth = 1.55;

    /// Everything returned is frozen, so any thread may call this.
    internal static GlobePictures Paint(Request request, IReadOnlyList<WorldAtlas.Country> atlas)
    {
        var visited = request.Visited.Split(' ', StringSplitOptions.RemoveEmptyEntries).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var countries = atlas.SelectMany(country => country.Rings.Select(ring =>
            (Visited: country.Code is not null && visited.Contains(country.Code), Line: GlobeOutline.Along(ring)))).ToArray();
        var grid = new[] { -60d, -30d, 0d, 30d, 60d }.Select(latitude => GlobeOutline.Along([(latitude, -180), (latitude, 0), (latitude, 180)]))
            .Concat(Enumerable.Range(0, 12).Select(index => GlobeOutline.Along([(-90, index * 30d), (90, index * 30d)]))).ToArray();
        var pixels = (int)Math.Clamp(Math.Ceiling(2 * request.Radius * request.Scale * Detail), 64, 2048);
        // The picture is 2 wide in its own measure, the globe's radius is 1.
        var line = LineWidth / request.Radius;
        var surface = new SolidColorBrush(request.Surface).Frozen();
        var land = new SolidColorBrush(request.Accent) { Opacity = 0.20 }.Frozen();
        var gridPen = new Pen(new SolidColorBrush(request.Stroke).Frozen(), 0.8 * line) { LineJoin = PenLineJoin.Bevel }.Frozen();
        var landPen = new Pen(new SolidColorBrush(request.Accent).Frozen(), 0.9 * line) { LineJoin = PenLineJoin.Bevel }.Frozen();
        // One for all six. BitmapSource.Create copies out of it.
        var bytes = new byte[pixels * pixels * 4];
        return new(request, GlobeFace.All.Select(face =>
        {
            var visual = new DrawingVisual();
            using (var drawing = visual.RenderOpen())
            {
                drawing.PushTransform(new MatrixTransform(pixels / 2d, 0, 0, -pixels / 2d, pixels / 2d, pixels / 2d));
                drawing.DrawRectangle(surface, null, new Rect(-1.1, -1.1, 2.2, 2.2));
                drawing.DrawGeometry(null, gridPen, Lines(grid, face));
                foreach (var (isVisited, outline) in countries)
                    if (isVisited && face.Clip(outline) is { Count: >= 3 } shape) drawing.DrawGeometry(land, null, Shape(shape));
                drawing.DrawGeometry(null, landPen, Lines(countries.Select(country => country.Line), face));
            }
            var target = new RenderTargetBitmap(pixels, pixels, 96, 96, PixelFormats.Pbgra32);
            target.Render(visual);
            // A plain copy: a render target holds on to the thread it was made on.
            target.CopyPixels(bytes, pixels * 4, 0);
            var picture = new ImageBrush(BitmapSource.Create(pixels, pixels, 96, 96, PixelFormats.Pbgra32, null, bytes, pixels * 4)) { ViewportUnits = BrushMappingMode.Absolute };
            RenderOptions.SetBitmapScalingMode(picture, BitmapScalingMode.Linear);
            var model = new GeometryModel3D(Patch(face), new DiffuseMaterial(picture));
            model.Freeze();
            return model;
        }).ToArray());
    }

    private static Geometry Lines(IEnumerable<GlobeDirection[]> lines, GlobeFace face)
    {
        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
            foreach (var run in lines.SelectMany(line => face.Runs(line)))
            {
                context.BeginFigure(new Point(run[0].X, run[0].Y), isFilled: false, isClosed: false);
                context.PolyLineTo(run.Skip(1).Select(p => new Point(p.X, p.Y)).ToArray(), isStroked: true, isSmoothJoin: false);
            }
        geometry.Freeze();
        return geometry;
    }

    private static Geometry Shape(List<(double X, double Y)> outline)
    {
        var geometry = new StreamGeometry { FillRule = FillRule.EvenOdd };
        using (var context = geometry.Open())
        {
            context.BeginFigure(new Point(outline[0].X, outline[0].Y), isFilled: true, isClosed: true);
            context.PolyLineTo(outline.Skip(1).Select(p => new Point(p.X, p.Y)).ToArray(), isStroked: false, isSmoothJoin: false);
        }
        geometry.Freeze();
        return geometry;
    }

    private static MeshGeometry3D Patch(GlobeFace face)
    {
        const int steps = 32;
        var mesh = new MeshGeometry3D();
        for (var row = 0; row <= steps; row++)
            for (var column = 0; column <= steps; column++)
            {
                // Even angles, so the triangles near the corners are no larger.
                var x = Math.Tan((column / (double)steps - 0.5) * Math.PI / 2);
                var y = Math.Tan((row / (double)steps - 0.5) * Math.PI / 2);
                var point = new Vector3D(face.Out.X + x * face.Right.X + y * face.Up.X, face.Out.Y + x * face.Right.Y + y * face.Up.Y, face.Out.Z + x * face.Right.Z + y * face.Up.Z);
                point.Normalize();
                mesh.Positions.Add((Point3D)point);
                mesh.Normals.Add(point);
                mesh.TextureCoordinates.Add(new Point((x + 1) / 2, (1 - y) / 2));
                if (column == steps || row == steps) continue;
                var corner = row * (steps + 1) + column;
                foreach (var index in new[] { corner, corner + 1, corner + steps + 2, corner, corner + steps + 2, corner + steps + 1 }) mesh.TriangleIndices.Add(index);
            }
        mesh.Freeze();
        return mesh;
    }
}

/// Routes as thin three-sided tubes just above the globe. A tube looks as wide
/// from any side; a flat ribbon would thin out towards the rim.
internal static class GlobeTubes
{
    internal static Material Material(Color colour, double opacity)
    {
        var material = new DiffuseMaterial(new SolidColorBrush(colour) { Opacity = opacity });
        material.Freeze();
        return material;
    }

    /// <param name="above">How many routes already lie below these.</param>
    internal static MeshGeometry3D Build(IReadOnlyList<GlobeDirection[]> arcs, double halfWidth, int above = 0)
    {
        var count = arcs.Sum(arc => arc.Length);
        var positions = new List<Point3D>(count * 3);
        var indices = new List<int>(count * 18);
        for (var number = 0; number < arcs.Count; number++)
        {
            var arc = arcs[number];
            if (arc.Length < 3) continue;
            var across = Vector3D.CrossProduct(Vector(arc[0]), Vector(arc[1]));
            if (across.Length < 1e-12) continue;
            across.Normalize();
            // Each a hair above the last. At one height, whichever was drawn
            // first would hide the others where they cross instead of blending.
            var height = 1 + 2 * halfWidth + (above + number) * 1e-5;
            var start = positions.Count;
            foreach (var point in arc)
                for (var side = 0; side < 3; side++)
                {
                    var (sin, cos) = Math.SinCos(Math.PI / 2 + side * 2 * Math.PI / 3);
                    positions.Add((Point3D)(Vector(point) * (height + sin * halfWidth * 1.15) + across * (cos * halfWidth * 1.15)));
                }
            for (var step = 0; step < arc.Length - 1; step++)
                for (var side = 0; side < 3; side++)
                {
                    int a = start + step * 3 + side, b = start + step * 3 + (side + 1) % 3;
                    indices.AddRange([a, a + 3, b + 3, a, b + 3, b]);
                }
        }
        var mesh = new MeshGeometry3D { Positions = new Point3DCollection(positions), TriangleIndices = new Int32Collection(indices) };
        mesh.Freeze();
        return mesh;
    }

    private static Vector3D Vector(GlobeDirection point) => new(point.X, point.Y, point.Z);
}
