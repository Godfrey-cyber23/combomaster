
/**
 * ComboMaster Fitness - Shared Shopping Cart
 *
 * Storage key: cm-shop-cart
 * Public API: window.ComboMasterCart
 *
 * Supports:
 * - Shop products
 * - Meal plans
 * - Subscriptions
 * - Quantity management
 * - Item removal
 * - Cart clearing
 * - Cart badge updates
 * - Cross-tab synchronisation
 */

(function () {
    "use strict";

    const STORAGE_KEY = "cm-shop-cart";

    // -----------------------------------------
    // HELPERS
    // -----------------------------------------

    function escapeHTML(value) {
        return String(value ?? "").replace(/[&<>"']/g, char => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#039;"
        })[char]);
    }

    function getCurrencyCode(value) {
        const code = String(value || "USD").toUpperCase();

        return /^[A-Z]{3}$/.test(code) ? code : "USD";
    }

    function formatPrice(amount, currency = "USD") {
        try {
            return new Intl.NumberFormat("en-ZM", {
                style: "currency",
                currency: getCurrencyCode(currency)
            }).format(Number(amount) || 0);
        } catch {
            return `${getCurrencyCode(currency)} ${(Number(amount) || 0).toFixed(2)}`;
        }
    }

    function normaliseItem(item) {
        if (!item || item.id === undefined || !item.name) {
            throw new Error("Product information is incomplete.");
        }

        const price = Number(item.price);
        const quantity = Math.floor(Number(item.quantity) || 1);

        if (!Number.isFinite(price) || price < 0) {
            throw new Error("Invalid product price.");
        }

        if (quantity < 1) {
            throw new Error("Invalid product quantity.");
        }

        return {
            id: String(item.id),
            name: String(item.name),
            price,
            currency: getCurrencyCode(item.currency),
            quantity,
            image: String(item.image || ""),
            item_type: String(item.item_type || "product"),
            price_unit: String(item.price_unit || "one-time")
        };
    }

    function getItemKey(item) {
        return `${item.item_type}:${item.id}`;
    }

    // -----------------------------------------
    // STORAGE
    // -----------------------------------------

    function getItems() {
        try {
            const stored = JSON.parse(
                localStorage.getItem(STORAGE_KEY) || "[]"
            );

            if (!Array.isArray(stored)) return [];

            return stored.map(item => {
                try {
                    return normaliseItem(item);
                } catch {
                    return null;
                }
            }).filter(Boolean);

        } catch (error) {
            console.error("Cart loading error:", error);
            return [];
        }
    }

    function saveItems(items) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(items));

            window.dispatchEvent(
                new CustomEvent("cart:updated", {
                    detail: { items }
                })
            );

            updateBadge();

            return true;

        } catch (error) {
            console.error("Cart saving error:", error);
            return false;
        }
    }

    // -----------------------------------------
    // ADD ITEM
    // -----------------------------------------

    function addItem(item) {
        const newItem = normaliseItem(item);
        const items = getItems();

        const existing = items.find(
            current => getItemKey(current) === getItemKey(newItem)
        );

        if (existing) {
            existing.quantity += newItem.quantity;
        } else {
            items.push(newItem);
        }

        if (!saveItems(items)) {
            throw new Error("Unable to save your cart. Please try again.");
        }

        render();

        return true;
    }

    // -----------------------------------------
    // QUANTITY MANAGEMENT
    // -----------------------------------------

    function updateQuantity(id, itemType, change) {
        const items = getItems();

        const item = items.find(current =>
            current.id === String(id) &&
            current.item_type === String(itemType || "product")
        );

        if (!item) return;

        item.quantity += change;

        if (item.quantity <= 0) {
            return removeItem(id, itemType);
        }

        saveItems(items);
        render();
    }

    function increaseQuantity(id, itemType) {
        updateQuantity(id, itemType, 1);
    }

    function decreaseQuantity(id, itemType) {
        updateQuantity(id, itemType, -1);
    }

    // -----------------------------------------
    // REMOVE ITEM
    // -----------------------------------------

    function removeItem(id, itemType) {
        const items = getItems().filter(item =>
            !(
                item.id === String(id) &&
                item.item_type === String(itemType || "product")
            )
        );

        saveItems(items);
        render();
    }

    // -----------------------------------------
    // CLEAR CART
    // -----------------------------------------

    function clearCart() {
        saveItems([]);
        render();
    }

    // -----------------------------------------
    // CART TOTALS
    // -----------------------------------------

    function getCount() {
        return getItems().reduce(
            (total, item) => total + item.quantity,
            0
        );
    }

    function getSubtotal() {
        return getItems().reduce(
            (total, item) => total + item.price * item.quantity,
            0
        );
    }

    function getCurrencyGroups() {
        const groups = {};

        getItems().forEach(item => {
            const currency = item.currency;

            groups[currency] = (groups[currency] || 0) +
                item.price * item.quantity;
        });

        return groups;
    }

    // -----------------------------------------
    // NAVIGATION BADGE
    // -----------------------------------------

    function updateBadge() {
        const count = getCount();

        document.querySelectorAll(
            "[data-cart-count], #cart-count, #cartCount"
        ).forEach(element => {
            element.textContent = count;
            element.hidden = count === 0;
        });
    }

    // -----------------------------------------
    // CART RENDERING
    // -----------------------------------------

    function render() {
        const container = document.getElementById("cart-items");
        const subtotalElement = document.getElementById("cart-subtotal");
        const checkoutButton = document.getElementById("cart-checkout");
        const messageElement = document.getElementById("cart-message");

        const items = getItems();

        if (container) {
            if (items.length === 0) {
                container.innerHTML = `
                    <div class="text-center py-10">
                        <div class="text-4xl mb-3">🛒</div>
                        <h3 class="font-semibold text-lg mb-2">
                            Your cart is empty
                        </h3>
                        <p class="text-sm text-muted-custom">
                            Explore our products and meal plans to get started.
                        </p>
                        <a href="shop.html"
                           class="btn-outline inline-block px-5 py-2 rounded-lg mt-4">
                            Continue Shopping
                        </a>
                    </div>
                `;
            } else {
                container.innerHTML = items.map(item => {
                    const itemTotal = item.price * item.quantity;

                    return `
                        <article class="glass-card rounded-xl p-4 flex flex-col sm:flex-row gap-4">

                            <div class="w-full sm:w-24 h-24 rounded-lg overflow-hidden bg-[var(--bg-secondary)] flex-shrink-0">
                                ${item.image ? `
                                    <img
                                        src="${escapeHTML(item.image)}"
                                        alt="${escapeHTML(item.name)}"
                                        class="w-full h-full object-cover"
                                        loading="lazy">
                                ` : ""}
                            </div>

                            <div class="flex-1 min-w-0">
                                <h3 class="font-semibold text-base">
                                    ${escapeHTML(item.name)}
                                </h3>

                                <p class="text-xs text-muted-custom mt-1">
                                    ${escapeHTML(item.item_type.replace(/_/g, " "))}
                                </p>

                                <p class="text-sm text-gold mt-2">
                                    ${formatPrice(item.price, item.currency)}
                                    ${item.price_unit === "month"
                                        ? "/month"
                                        : ""}
                                </p>

                                <div class="flex items-center gap-3 mt-3">

                                    <button
                                        type="button"
                                        data-cart-action="decrease"
                                        data-cart-id="${escapeHTML(item.id)}"
                                        data-cart-type="${escapeHTML(item.item_type)}"
                                        aria-label="Decrease quantity"
                                        class="btn-outline w-8 h-8 rounded-lg">
                                        −
                                    </button>

                                    <span class="text-sm font-semibold">
                                        ${item.quantity}
                                    </span>

                                    <button
                                        type="button"
                                        data-cart-action="increase"
                                        data-cart-id="${escapeHTML(item.id)}"
                                        data-cart-type="${escapeHTML(item.item_type)}"
                                        aria-label="Increase quantity"
                                        class="btn-outline w-8 h-8 rounded-lg">
                                        +
                                    </button>

                                </div>
                            </div>

                            <div class="flex sm:flex-col items-center sm:items-end justify-between gap-3">

                                <strong class="text-gold">
                                    ${formatPrice(itemTotal, item.currency)}
                                </strong>

                                <button
                                    type="button"
                                    data-cart-action="remove"
                                    data-cart-id="${escapeHTML(item.id)}"
                                    data-cart-type="${escapeHTML(item.item_type)}"
                                    class="text-xs text-red-400 hover:text-red-300">
                                    Remove
                                </button>

                            </div>

                        </article>
                    `;
                }).join("");
            }
        }

        // Do not add amounts in different currencies together.
        if (subtotalElement) {
            const groups = getCurrencyGroups();
            const currencies = Object.keys(groups);

            subtotalElement.innerHTML = currencies.length
                ? currencies.map(currency =>
                    `<span>${formatPrice(groups[currency], currency)}</span>`
                ).join("<br>")
                : formatPrice(0, "USD");
        }

        // Checkout remains disabled until backend integration is complete.
        if (checkoutButton) {
            checkoutButton.disabled = true;
            checkoutButton.textContent = "Checkout unavailable";
        }

        if (messageElement && items.length > 0) {
            messageElement.textContent =
                "Your items are saved. Checkout will be available once secure order and payment processing is connected.";
        }

        updateBadge();
    }

    // -----------------------------------------
    // EVENT HANDLERS
    // -----------------------------------------

    document.addEventListener("click", function (event) {
        const actionButton = event.target.closest("[data-cart-action]");

        if (actionButton) {
            const action = actionButton.dataset.cartAction;
            const id = actionButton.dataset.cartId;
            const type = actionButton.dataset.cartType || "product";

            if (action === "increase") {
                increaseQuantity(id, type);
            } else if (action === "decrease") {
                decreaseQuantity(id, type);
            } else if (action === "remove") {
                removeItem(id, type);
            }

            return;
        }

        if (event.target.closest("#cart-clear")) {
            clearCart();
        }
    });

    // -----------------------------------------
    // CROSS-TAB SYNCHRONISATION
    // -----------------------------------------

    window.addEventListener("storage", function (event) {
        if (event.key === STORAGE_KEY) {
            render();
        }
    });

    // Re-render after shared layout/component injection.
    window.addEventListener("layout:ready", render);
    window.addEventListener("cart:updated", render);

    document.addEventListener("DOMContentLoaded", render);

    // -----------------------------------------
    // PUBLIC API
    // -----------------------------------------

    window.ComboMasterCart = {
        addItem,
        removeItem,
        increaseQuantity,
        decreaseQuantity,
        clearCart,
        getItems,
        getCount,
        getSubtotal,
        getCurrencyGroups,
        updateBadge,
        render
    };

    // Initial render when loaded after DOMContentLoaded.
    if (document.readyState !== "loading") {
        render();
    }

})();
