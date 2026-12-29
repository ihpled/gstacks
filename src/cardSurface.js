import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import St from 'gi://St';

// Style presets matching GStacks' dark-glass card palette
export const FAN_CARD_STYLE = Object.freeze({
    bg: [34 / 255, 34 / 255, 38 / 255, 0.88],
    border: [1, 1, 1, 0.22],
    borderWidth: 1,
    shadowOffsetY: 5,
    shadowBlur: 16,
    shadowAlpha: 0.55,
});

export const FAN_CARD_STYLE_MORE = Object.freeze({
    bg: [45 / 255, 52 / 255, 68 / 255, 0.92],
    border: [130 / 255, 175 / 255, 1, 0.40],
    borderWidth: 1,
    shadowOffsetY: 5,
    shadowBlur: 16,
    shadowAlpha: 0.55,
});

export const FAN_CARD_STYLE_ACTIVE = Object.freeze({
    bg: [58 / 255, 58 / 255, 66 / 255, 0.96],
    border: [1, 1, 1, 0.48],
    borderWidth: 1,
    shadowOffsetY: 7,
    shadowBlur: 20,
    shadowAlpha: 0.65,
});

export const PILE_CARD_STYLE_BACK = Object.freeze({
    bg: [42 / 255, 42 / 255, 46 / 255, 0.88],
    border: [1, 1, 1, 0.22],
    borderWidth: 1,
    shadowOffsetY: 2,
    shadowBlur: 6,
    shadowAlpha: 0.45,
});

export const PILE_CARD_STYLE_FRONT = Object.freeze({
    bg: [52 / 255, 52 / 255, 58 / 255, 0.94],
    border: [1, 1, 1, 0.34],
    borderWidth: 1,
    shadowOffsetY: 3,
    shadowBlur: 8,
    shadowAlpha: 0.55,
});

function roundedRectPath(cr, x, y, w, h, r) {
    const radius = Math.max(0, Math.min(r, w / 2, h / 2));
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, (3 * Math.PI) / 2);
    cr.closePath();
}

function computeCanvasPad(size, maxAngleDeg, maxShadowBlur, maxShadowOffsetY) {
    const rad = (Math.abs(maxAngleDeg) * Math.PI) / 180;
    const rotExpand = Math.ceil((size * (Math.cos(rad) + Math.sin(rad)) - size) / 2);
    const shadowMargin = Math.ceil(maxShadowBlur + Math.abs(maxShadowOffsetY));
    return rotExpand + shadowMargin + 3;
}

/**
 * Builds an anti-aliased rotatable card widget.
 *
 * Instead of rotating a CSS-styled St.Bin (whose opaque 1px border sits flush
 * against the quad edges and gets hard-clipped without MSAA by OpenGL), the
 * card background, border, and soft drop shadow are vector-rasterized directly
 * at the target rotation angle on an axis-aligned Cairo St.DrawingArea, while
 * only the inner icon/thumbnail content bin uses GPU rotation.
 *
 * Returns `{ actor, setChild, setAngle, setStyle }`.
 */
export function createSmoothCard({
    size,
    angle = 0,
    maxAngle = 10,
    radius = 10,
    style = FAN_CARD_STYLE,
    maxShadowBlur = null,
    maxShadowOffsetY = null,
    styleClass = '',
    x = 0,
    y = 0,
    opacity = 255,
}) {
    let currentAngle = angle;
    let currentStyle = style;

    const effMaxAngle = Math.max(Math.abs(angle), Math.abs(maxAngle));
    const effMaxBlur = maxShadowBlur ?? (style.shadowBlur || 0);
    const effMaxOffsetY = maxShadowOffsetY ?? (style.shadowOffsetY || 0);
    const pad = computeCanvasPad(size, effMaxAngle, effMaxBlur, effMaxOffsetY);
    const canvasSize = size + pad * 2;

    const actor = new St.Widget({
        style_class: styleClass,
        layout_manager: new Clutter.FixedLayout(),
        width: size,
        height: size,
        x,
        y,
        opacity,
    });

    const bgArea = new St.DrawingArea({
        reactive: false,
        can_focus: false,
        x: -pad,
        y: -pad,
        width: canvasSize,
        height: canvasSize,
    });

    bgArea.connect('repaint', area => {
        const cr = area.get_context();
        const [surfaceW, surfaceH] = area.get_surface_size();
        if (surfaceW <= 0 || surfaceH <= 0) {
            cr.$dispose();
            return;
        }

        // Clear canvas to full transparency
        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        // Scale physical surface pixels to logical coordinates (HiDPI-safe)
        cr.scale(surfaceW / canvasSize, surfaceH / canvasSize);

        const cx = canvasSize / 2;
        const cy = canvasSize / 2;
        const angleRad = (currentAngle * Math.PI) / 180;
        const s = currentStyle;

        // 1. Soft drop shadow (vertical screen-space offset, card-aligned rotation)
        if (s.shadowAlpha > 0 && s.shadowBlur > 0) {
            cr.save();
            cr.translate(cx, cy + (s.shadowOffsetY || 0));
            cr.rotate(angleRad);

            const steps = Math.max(6, Math.min(14, Math.round(s.shadowBlur)));
            const maxAlpha = s.shadowAlpha * 0.55;
            for (let k = steps; k >= 1; k--) {
                const u = k / steps;
                const spread = u * s.shadowBlur * 0.9;
                const weight = Math.pow(1 - (k - 0.5) / steps, 2.0);
                const layerAlpha = Math.min(0.25, (maxAlpha / (steps * 0.36)) * weight);
                if (layerAlpha < 0.002)
                    continue;
                cr.setSourceRGBA(0, 0, 0, layerAlpha);
                roundedRectPath(
                    cr,
                    -size / 2 - spread / 2,
                    -size / 2 - spread / 2,
                    size + spread,
                    size + spread,
                    radius + spread / 2
                );
                cr.fill();
            }
            cr.restore();

            // Cut out card interior (inset 0.5px to avoid seam) so translucent card fill
            // is not darkened by its own drop shadow, matching CSS box-shadow semantics.
            cr.save();
            cr.translate(cx, cy);
            cr.rotate(angleRad);
            roundedRectPath(
                cr,
                -size / 2 + 0.5,
                -size / 2 + 0.5,
                size - 1,
                size - 1,
                Math.max(0, radius - 0.5)
            );
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.fill();
            cr.restore();
        }

        // 2. Rotated card background fill + vector-antialiased 1px inset border
        cr.save();
        cr.translate(cx, cy);
        cr.rotate(angleRad);

        roundedRectPath(cr, -size / 2, -size / 2, size, size, radius);
        cr.setSourceRGBA(s.bg[0], s.bg[1], s.bg[2], s.bg[3]);
        cr.fill();

        const bw = s.borderWidth ?? 1;
        if (bw > 0 && s.border && s.border[3] > 0) {
            const inset = bw / 2;
            roundedRectPath(
                cr,
                -size / 2 + inset,
                -size / 2 + inset,
                size - bw,
                size - bw,
                Math.max(0, radius - inset)
            );
            cr.setLineWidth(bw);
            cr.setSourceRGBA(s.border[0], s.border[1], s.border[2], s.border[3]);
            cr.stroke();
        }

        cr.restore();
        cr.$dispose();
    });

    const contentBin = new St.Bin({
        reactive: false,
        can_focus: false,
        x: 0,
        y: 0,
        width: size,
        height: size,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
    });
    contentBin.set_pivot_point(0.5, 0.5);
    contentBin.rotation_angle_z = currentAngle;

    actor.add_child(bgArea);
    actor.add_child(contentBin);

    return {
        actor,
        setChild(child) {
            contentBin.set_child(child);
        },
        setAngle(nextAngle) {
            if (nextAngle === currentAngle)
                return;
            currentAngle = nextAngle;
            contentBin.rotation_angle_z = nextAngle;
            bgArea.queue_repaint();
        },
        setStyle(nextStyle) {
            if (!nextStyle || nextStyle === currentStyle)
                return;
            currentStyle = nextStyle;
            bgArea.queue_repaint();
        },
    };
}
