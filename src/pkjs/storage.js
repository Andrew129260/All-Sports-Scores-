let cachedFavorites = null;

function normalizeFavoriteTeamID(teamID) {
    const str = String(teamID == null ? "" : teamID).trim();

    // Legacy FIBA migration: 14,000,000 range -> 13,000,000 range.
    if (/^\d+$/.test(str)) {
        const parsedId = Number(str);

        if (parsedId >= 14000000 && parsedId < 15000000) {
            return String(parsedId - 1000000);
        }
    }

    return str;
}

function storedFavorites() {
    if (cachedFavorites !== null) {
        return cachedFavorites;
    }

    try {
        const storedOrNull = localStorage.getItem('favorites');

        if (storedOrNull == null) {
            cachedFavorites = [];
        } else {
            const parsed = JSON.parse(storedOrNull);
            cachedFavorites = Array.isArray(parsed)
                ? parsed.filter(ft => ft && typeof ft === 'object')
                : [];
        }
    } catch (e) {
        console.log("[STORAGE] Failed to parse favorites: " + e);
        cachedFavorites = [];
    }

    return cachedFavorites;
}

function updateFavorite(favoriteTeam) {
    if (!favoriteTeam) {
        return false;
    }

    const targetId = normalizeFavoriteTeamID(favoriteTeam.teamID);
    let currentFavorites = storedFavorites();

    const exists = currentFavorites.some(
        ft =>
            ft.sport == favoriteTeam.sport &&
            normalizeFavoriteTeamID(ft.teamID) === targetId
    );

    if (exists) {
        // Remove matching favorite (including any legacy 14M FIBA entry)
        currentFavorites = currentFavorites.filter(
            ft =>
                ft.sport != favoriteTeam.sport ||
                normalizeFavoriteTeamID(ft.teamID) !== targetId
        );

        try {
            localStorage.setItem('favorites', JSON.stringify(currentFavorites));
        } catch (e) {
            console.log("[STORAGE] Failed to save favorites: " + e);
        }

        cachedFavorites = currentFavorites;
        return false;
    } else {
        currentFavorites = currentFavorites.concat([favoriteTeam]);

        try {
            localStorage.setItem('favorites', JSON.stringify(currentFavorites));
        } catch (e) {
            console.log("[STORAGE] Failed to save favorites: " + e);
        }

        cachedFavorites = currentFavorites;
        return true;
    }
}

module.exports = {
    normalizeFavoriteTeamID: normalizeFavoriteTeamID,
    storedFavorites: storedFavorites,
    updateFavorite: updateFavorite
};
