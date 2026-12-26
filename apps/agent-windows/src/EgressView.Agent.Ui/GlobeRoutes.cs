using System.Windows.Media;
using System.Windows.Media.Media3D;
using EgressView.Agent.Core;
using Color = System.Windows.Media.Color;

namespace EgressView.Agent.Ui;

/// The near side of the routes, as flat bands facing the reader (P3-221).
///
/// Thin tubes on the sphere needed nothing worked out while it turned, but
/// where dozens of routes run side by side they hid parts of each other
/// instead of blending, which showed as dots, and at the rim they stood out
/// past it. Only the corners of the bands are worked out for each frame; the
/// graphics card still does the drawing.
internal sealed class GlobeRoutes
{
    private readonly MeshGeometry3D mesh = new();
    private readonly double front;
    private GlobeDirection[][] arcs = [];
    private Point3D[] corners = [];
    private GlobeDirection[] held = [];

    internal GeometryModel3D Model { get; }

    /// <param name="front">How near the reader the lowest band lies. The globe
    /// reaches 1; the bands are all in front of it.</param>
    internal GlobeRoutes(double front) { this.front = front; Model = new GeometryModel3D { Geometry = mesh }; }

    internal void Place(GlobeDirection[][] lines, Color colour, double opacity)
    {
        arcs = lines;
        held = new GlobeDirection[lines.Length == 0 ? 0 : lines.Max(line => line.Length)];
        corners = new Point3D[lines.Sum(line => line.Length) * 2];
        var indices = new List<int>(corners.Length * 3);
        var start = 0;
        foreach (var line in lines)
        {
            for (var step = 0; step < line.Length - 1; step++)
            {
                var at = start + step * 2;
                indices.AddRange([at, at + 1, at + 3, at, at + 3, at + 2]);
            }
            start += line.Length * 2;
        }
        var order = new Int32Collection(indices);
        order.Freeze();
        mesh.Positions = null;
        mesh.TriangleIndices = order;
        var material = new DiffuseMaterial(new SolidColorBrush(colour) { Opacity = opacity });
        material.Freeze();
        Model.Material = material;
        // Seen from both sides: which way round a band's corners go depends on
        // which way the route runs.
        Model.BackMaterial = material;
    }

    /// Works the corners out for the globe as it is turned now, and counts the
    /// stretch of each route that is behind it.
    internal void Turn(Func<GlobeDirection, GlobeDirection> turn, double halfWidth, GlobeRim rim)
    {
        if (corners.Length == 0) return;
        var start = 0;
        for (var number = 0; number < arcs.Length; number++)
        {
            var arc = arcs[number];
            var turned = held.AsSpan(0, arc.Length);
            for (var step = 0; step < arc.Length; step++) turned[step] = turn(arc[step]);
            rim.AddBehind(turned);
            GlobeRim.HoldAtRim(turned);
            // Each nearer than the last, so every crossing blends.
            var depth = front + number * 1e-4;
            for (var step = 0; step < turned.Length; step++)
            {
                var before = turned[Math.Max(step - 1, 0)];
                var after = turned[Math.Min(step + 1, turned.Length - 1)];
                double x = after.X - before.X, y = after.Y - before.Y, length = Math.Sqrt(x * x + y * y);
                var (acrossX, acrossY) = length < 1e-9 ? (0d, 0d) : (-y / length * halfWidth, x / length * halfWidth);
                corners[start++] = new Point3D(turned[step].X + acrossX, turned[step].Y + acrossY, depth);
                corners[start++] = new Point3D(turned[step].X - acrossX, turned[step].Y - acrossY, depth);
            }
        }
        var positions = new Point3DCollection(corners);
        positions.Freeze();
        mesh.Positions = positions;
    }
}
