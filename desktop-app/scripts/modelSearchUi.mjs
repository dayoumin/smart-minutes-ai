import assert from 'node:assert/strict';

export async function assertPlainModelSearchStatus(results, message) {
    const status = results.getByRole('status').getByText(message, { exact: true });
    await status.waitFor({ timeout: 10000 });
    assert.equal(await results.getByRole('alert').count(), 0, 'lookup feedback uses a quiet status');
    const styles = await status.evaluate(element => {
        const reference = document.createElement('span');
        reference.style.color = 'var(--text-muted)';
        element.append(reference);
        const muted = getComputedStyle(reference).color;
        reference.remove();

        const resultRegion = element.closest('section[aria-label="요약 모델 검색 결과"]');
        const surfaces = [];
        for (let surface = element; surface; surface = surface.parentElement) {
            const style = getComputedStyle(surface);
            surfaces.push({ background: style.backgroundColor, border: style.borderWidth });
            if (surface === resultRegion) break;
        }
        return { muted, color: getComputedStyle(element).color, surfaces };
    });
    assert.equal(styles.color, styles.muted, `${message} uses the muted text token`);
    for (const { background, border } of styles.surfaces) {
        assert.equal(background, 'rgba(0, 0, 0, 0)', `${message} has no banner background`);
        assert.equal(border, '0px', `${message} has no banner border`);
    }
}
