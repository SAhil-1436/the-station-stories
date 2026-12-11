import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Utensils,
  Users,
  Shield,
  Settings,
  Plus,
  Edit3,
  Trash2,
  Check,
  AlertTriangle,
  Search,
  UserPlus,
  Lock,
  Save,
  KeyRound,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import {
  getLocalCategories,
  getLocalMenuItems,
  saveLocalCategory,
  deleteLocalCategory,
  saveLocalMenuItem,
  toggleLocalMenuItemAvailability,
  deleteLocalMenuItem,
  getLocalCustomers,
  saveLocalCustomer,
  deleteLocalCustomer,
  getLocalStaffList,
  deleteLocalStaffRecord,
  getLocalRestaurantSettings,
  saveLocalRestaurantSettings,
  paiseToRupees,
  toPaise,
} from '../../db/posDatabase';
import { saveLocalStaffWithPin } from '../../utils/offlineAuth';

/**
 * Local-First POS Management Modal (Phase 6B)
 * Manages IndexedDB Menu/Categories, Customers, Local Staff & PINs, and Store Settings.
 * Role-gated: Manager accesses all 4 tabs; Cashier accesses Customers only.
 */
export default function PosManagementModal({
  isOpen,
  onClose,
  initialTab = 'menu',
  onCatalogUpdated,
  onSettingsUpdated,
  onSelectCustomerForOrder,
}) {
  const { staff, isManager, refreshStaffSession } = usePosAuth();
  const [activeTab, setActiveTab] = useState(isManager ? initialTab : 'customers');
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);

  // Sync tab when opened
  useEffect(() => {
    if (isOpen) {
      setError(null);
      setFeedback(null);
      if (isManager) {
        setActiveTab(initialTab || 'menu');
      } else {
        setActiveTab('customers');
      }
    }
  }, [isOpen, initialTab, isManager]);

  // Escape handler
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const tabs = [
    { id: 'menu', label: 'Menu & Categories', icon: Utensils, managerOnly: true },
    { id: 'customers', label: 'Customers', icon: Users, managerOnly: false },
    { id: 'staff', label: 'Staff & PINs', icon: Shield, managerOnly: true },
    { id: 'settings', label: 'Store Settings', icon: Settings, managerOnly: true },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl max-h-[90vh] bg-ivory rounded-3xl border border-lavender-200 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="bg-plum-900 text-ivory px-5 py-4 flex items-center justify-between shrink-0 border-b border-plum-800">
          <div>
            <h2 className="font-serif font-bold text-lg text-ivory">
              Local POS Counter Management
            </h2>
            <p className="text-[11px] text-ivory-200/75">
              IndexedDB Source of Truth • Operator: {staff?.fullName || staff?.username} ({staff?.role})
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full hover:bg-plum-800 text-ivory-200 hover:text-white transition-colors cursor-pointer"
            aria-label="Close management modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs */}
        <div className="px-5 py-2.5 bg-white border-b border-lavender-200 flex flex-wrap items-center gap-2 shrink-0">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const locked = tab.managerOnly && !isManager;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                disabled={locked}
                onClick={() => {
                  setError(null);
                  setFeedback(null);
                  setActiveTab(tab.id);
                }}
                className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border transition-all ${
                  locked
                    ? 'bg-zinc-50 text-zinc-400 border-zinc-200 cursor-not-allowed'
                    : isActive
                    ? 'bg-plum-royal text-ivory border-plum-royal shadow-xs'
                    : 'bg-lavender-50 hover:bg-lavender-100 text-plum-royal border-lavender-200 cursor-pointer'
                }`}
              >
                <Icon className="w-3.5 h-3.5 text-gold" />
                <span>{tab.label}</span>
                {locked && <Lock className="w-3 h-3 text-zinc-400 ml-0.5" />}
              </button>
            );
          })}
        </div>

        {/* Shared Alerts */}
        {(error || feedback) && (
          <div className="px-5 pt-3 shrink-0 space-y-2">
            {error && (
              <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {feedback && (
              <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-center gap-2">
                <Check className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{feedback}</span>
              </div>
            )}
          </div>
        )}

        {/* Active Tab Body */}
        <div className="flex-1 overflow-y-auto p-5">
          {activeTab === 'menu' && isManager && (
            <MenuCatalogTab
              actor={staff}
              onCatalogUpdated={onCatalogUpdated}
              setError={setError}
              setFeedback={setFeedback}
            />
          )}

          {activeTab === 'customers' && (
            <CustomersTab
              onSelectCustomerForOrder={onSelectCustomerForOrder}
              onClose={onClose}
              setError={setError}
              setFeedback={setFeedback}
            />
          )}

          {activeTab === 'staff' && isManager && (
            <StaffTab
              actor={staff}
              onStaffChanged={refreshStaffSession}
              setError={setError}
              setFeedback={setFeedback}
            />
          )}

          {activeTab === 'settings' && isManager && (
            <SettingsTab
              actor={staff}
              onSettingsUpdated={onSettingsUpdated}
              setError={setError}
              setFeedback={setFeedback}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/* ========================================================================== */
/* TAB 1: MENU & CATEGORIES (INTEGER PAISE)                                   */
/* ========================================================================== */

function MenuCatalogTab({ actor, onCatalogUpdated, setError, setFeedback }) {
  const actorOptions = { actorRole: actor?.role, actorId: actor?.id };
  const [categories, setCategories] = useState([]);
  const [items, setItems] = useState([]);
  const [itemSearch, setItemSearch] = useState('');

  // Category Form State
  const [catForm, setCatForm] = useState({ id: null, name: '', hindiName: '', displayOrder: 1 });

  // Item Form State
  const [itemForm, setItemForm] = useState({
    id: null,
    name: '',
    hindiName: '',
    categoryId: '',
    price: '',
    veg: true,
    available: true,
  });

  const loadData = useCallback(async () => {
    const [cats, menu] = await Promise.all([
      getLocalCategories(),
      getLocalMenuItems({ includeInactive: false }),
    ]);
    setCategories(cats);
    setItems(menu);
    setItemForm((prev) => ({
      ...prev,
      categoryId: prev.categoryId || (cats[0]?.id ? String(cats[0].id) : ''),
    }));
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    try {
      await saveLocalCategory(catForm, actorOptions);
      setCatForm({ id: null, name: '', hindiName: '', displayOrder: categories.length + 2 });
      await loadData();
      onCatalogUpdated?.();
      setFeedback('Category saved locally in IndexedDB.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDeleteCategory = async (catId) => {
    setError(null);
    setFeedback(null);
    try {
      await deleteLocalCategory(catId, actorOptions);
      await loadData();
      onCatalogUpdated?.();
      setFeedback('Category removed.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleSaveItem = async (e) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    try {
      const pricePaise = toPaise(itemForm.price);
      await saveLocalMenuItem(
        {
          ...itemForm,
          categoryId: Number(itemForm.categoryId),
          pricePaise,
        },
        actorOptions
      );
      setItemForm({
        id: null,
        name: '',
        hindiName: '',
        categoryId: categories[0]?.id ? String(categories[0].id) : '',
        price: '',
        veg: true,
        available: true,
      });
      await loadData();
      onCatalogUpdated?.();
      setFeedback('Menu item saved with integer-paise pricing.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleToggleAvailability = async (item) => {
    setError(null);
    try {
      await toggleLocalMenuItemAvailability(item.id, !item.available, actorOptions);
      await loadData();
      onCatalogUpdated?.();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDeleteItem = async (itemId) => {
    setError(null);
    setFeedback(null);
    try {
      await deleteLocalMenuItem(itemId, actorOptions);
      await loadData();
      onCatalogUpdated?.();
      setFeedback('Menu item deleted. Historical bills remain untouched.');
    } catch (err) {
      setError(err.message);
    }
  };

  const filteredItems = items.filter((it) => {
    if (!itemSearch.trim()) return true;
    const q = itemSearch.toLowerCase();
    return it.name.toLowerCase().includes(q) || String(it.categoryName || '').toLowerCase().includes(q);
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      {/* Categories Column */}
      <div className="lg:col-span-4 space-y-4">
        <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-3">
          <h3 className="font-serif font-bold text-sm text-plum-royal">
            {catForm.id ? 'Edit Category' : 'Add Category'}
          </h3>
          <form onSubmit={handleSaveCategory} className="space-y-2.5 text-xs">
            <input
              type="text"
              value={catForm.name}
              onChange={(e) => setCatForm((p) => ({ ...p, name: e.target.value }))}
              placeholder="Category Name *"
              className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={catForm.hindiName}
                onChange={(e) => setCatForm((p) => ({ ...p, hindiName: e.target.value }))}
                placeholder="Hindi Name (opt)"
                className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
              />
              <input
                type="number"
                min={0}
                value={catForm.displayOrder}
                onChange={(e) => setCatForm((p) => ({ ...p, displayOrder: e.target.value }))}
                placeholder="Order"
                className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
              />
            </div>
            <div className="flex gap-2">
              <button
                type="submit"
                className="flex-1 py-2 px-3 rounded-xl bg-plum-royal hover:bg-plum-dark text-ivory font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-gold" />
                <span>{catForm.id ? 'Update' : 'Add Category'}</span>
              </button>
              {catForm.id && (
                <button
                  type="button"
                  onClick={() => setCatForm({ id: null, name: '', hindiName: '', displayOrder: categories.length + 1 })}
                  className="px-3 py-2 rounded-xl bg-lavender-100 text-plum-royal font-semibold cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </div>

        <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-2 max-h-72 overflow-y-auto">
          <div className="text-xs font-bold text-plum-royal uppercase tracking-wider">
            Categories ({categories.length})
          </div>
          {categories.length === 0 ? (
            <p className="text-xs text-body-muted italic">No categories added yet.</p>
          ) : (
            categories.map((cat) => (
              <div
                key={cat.id}
                className="p-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 flex items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-plum-royal truncate">
                    {cat.name}
                    {cat.hindiName && <span className="ml-1 text-body-muted font-hindi">({cat.hindiName})</span>}
                  </div>
                  <div className="text-[10px] text-body-muted font-mono">
                    Order #{cat.displayOrder} • {cat.itemCount || 0} items
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => setCatForm({ id: cat.id, name: cat.name, hindiName: cat.hindiName || '', displayOrder: cat.displayOrder })}
                    className="p-1.5 rounded-lg hover:bg-white text-plum-royal cursor-pointer"
                    title="Edit Category"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteCategory(cat.id)}
                    className="p-1.5 rounded-lg hover:bg-red-50 text-red-600 cursor-pointer"
                    title="Delete Category"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Menu Items Column */}
      <div className="lg:col-span-8 space-y-4">
        <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-3">
          <h3 className="font-serif font-bold text-sm text-plum-royal">
            {itemForm.id ? 'Edit Menu Item' : 'Add Menu Item'}
          </h3>
          <form onSubmit={handleSaveItem} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
            <input
              type="text"
              value={itemForm.name}
              onChange={(e) => setItemForm((p) => ({ ...p, name: e.target.value }))}
              placeholder="Dish Name *"
              className="px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
            />
            <input
              type="text"
              value={itemForm.hindiName}
              onChange={(e) => setItemForm((p) => ({ ...p, hindiName: e.target.value }))}
              placeholder="Hindi Name (optional)"
              className="px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
            />
            <select
              value={itemForm.categoryId}
              onChange={(e) => setItemForm((p) => ({ ...p, categoryId: e.target.value }))}
              className="px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
            >
              <option value="">Select Category *</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>

            <input
              type="number"
              step="0.01"
              min="0"
              value={itemForm.price}
              onChange={(e) => setItemForm((p) => ({ ...p, price: e.target.value }))}
              placeholder="Price (INR) *"
              className="px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
            />

            <label className="flex items-center gap-2 px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 cursor-pointer">
              <input
                type="checkbox"
                checked={itemForm.veg}
                onChange={(e) => setItemForm((p) => ({ ...p, veg: e.target.checked }))}
              />
              <span>Vegetarian</span>
            </label>

            <div className="flex gap-2">
              <button
                type="submit"
                disabled={categories.length === 0}
                className="flex-1 py-2 px-3 rounded-xl bg-plum-royal hover:bg-plum-dark text-ivory font-semibold disabled:opacity-50 inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-gold" />
                <span>{itemForm.id ? 'Save Item' : 'Add Dish'}</span>
              </button>
              {itemForm.id && (
                <button
                  type="button"
                  onClick={() =>
                    setItemForm({
                      id: null,
                      name: '',
                      hindiName: '',
                      categoryId: categories[0]?.id ? String(categories[0].id) : '',
                      price: '',
                      veg: true,
                      available: true,
                    })
                  }
                  className="px-3 py-2 rounded-xl bg-lavender-100 text-plum-royal font-semibold cursor-pointer"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </div>

        <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="text-xs font-bold text-plum-royal uppercase tracking-wider">
              Local Menu Items ({items.length})
            </div>
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-body-muted absolute left-3 top-2.5" />
              <input
                type="text"
                value={itemSearch}
                onChange={(e) => setItemSearch(e.target.value)}
                placeholder="Search local dishes..."
                className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-lavender-200 text-xs"
              />
            </div>
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-lavender-100">
            {filteredItems.length === 0 ? (
              <p className="text-xs text-body-muted italic py-4 text-center">
                No menu items stored in IndexedDB yet. Create a category first, then add dishes above.
              </p>
            ) : (
              filteredItems.map((item) => (
                <div key={item.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2.5 h-2.5 rounded-full shrink-0 ${item.veg ? 'bg-emerald-600' : 'bg-red-600'}`}
                      />
                      <span className="font-semibold text-plum-royal truncate">{item.name}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-lavender-100 text-body-muted">
                        {item.categoryName}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-plum-royal mt-0.5 pl-4">
                      ₹{paiseToRupees(item.pricePaise).toFixed(2)} ({item.pricePaise} paise)
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleAvailability(item)}
                      className={`px-2.5 py-1 rounded-full text-[10px] font-bold border cursor-pointer ${
                        item.available
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : 'bg-red-50 text-red-700 border-red-200'
                      }`}
                    >
                      {item.available ? 'Available' : '86 / Out'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setItemForm({
                          id: item.id,
                          name: item.name,
                          hindiName: item.hindiName || '',
                          categoryId: String(item.categoryId || ''),
                          price: String(paiseToRupees(item.pricePaise)),
                          veg: Boolean(item.veg),
                          available: Boolean(item.available),
                        })
                      }
                      className="p-1.5 rounded-lg hover:bg-lavender-100 text-plum-royal cursor-pointer"
                      title="Edit Dish"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteItem(item.id)}
                      className="p-1.5 rounded-lg hover:bg-red-50 text-red-600 cursor-pointer"
                      title="Delete Dish"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ========================================================================== */
/* TAB 2: LOCAL CUSTOMERS                                                     */
/* ========================================================================== */

function CustomersTab({ onSelectCustomerForOrder, onClose, setError, setFeedback }) {
  const [customers, setCustomers] = useState([]);
  const [search, setSearch] = useState('');
  const [form, setForm] = useState({ id: null, name: '', phone: '', notes: '' });

  const loadCustomers = useCallback(async (q = '') => {
    const list = await getLocalCustomers(q);
    setCustomers(list);
  }, []);

  useEffect(() => {
    loadCustomers(search);
  }, [search, loadCustomers]);

  const handleSave = async (e) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    try {
      await saveLocalCustomer(form);
      setForm({ id: null, name: '', phone: '', notes: '' });
      await loadCustomers(search);
      setFeedback('Customer saved locally in IndexedDB.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDelete = async (id) => {
    setError(null);
    setFeedback(null);
    try {
      await deleteLocalCustomer(id);
      await loadCustomers(search);
      setFeedback('Customer record removed.');
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <div className="lg:col-span-4 bg-white rounded-2xl border border-lavender-200 p-4 space-y-3 self-start">
        <h3 className="font-serif font-bold text-sm text-plum-royal">
          {form.id ? 'Edit Customer' : 'Add Local Customer'}
        </h3>
        <form onSubmit={handleSave} className="space-y-2.5 text-xs">
          <input
            type="text"
            value={form.name}
            onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
            placeholder="Customer Name *"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
          <input
            type="tel"
            maxLength={10}
            value={form.phone}
            onChange={(e) => setForm((p) => ({ ...p, phone: e.target.value.replace(/\D/g, '').slice(0, 10) }))}
            placeholder="10-Digit Phone Number *"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
          />
          <textarea
            rows={2}
            value={form.notes}
            onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
            placeholder="Notes / Preferences (optional)"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
          <div className="flex gap-2">
            <button
              type="submit"
              className="flex-1 py-2 px-3 rounded-xl bg-plum-royal hover:bg-plum-dark text-ivory font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5 text-gold" />
              <span>{form.id ? 'Update Customer' : 'Save Customer'}</span>
            </button>
            {form.id && (
              <button
                type="button"
                onClick={() => setForm({ id: null, name: '', phone: '', notes: '' })}
                className="px-3 py-2 rounded-xl bg-lavender-100 text-plum-royal font-semibold cursor-pointer"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>

      <div className="lg:col-span-8 bg-white rounded-2xl border border-lavender-200 p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="text-xs font-bold text-plum-royal uppercase tracking-wider">
            Saved Customers ({customers.length})
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-body-muted absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search phone or name..."
              className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-lavender-200 text-xs"
            />
          </div>
        </div>

        <div className="max-h-80 overflow-y-auto divide-y divide-lavender-100">
          {customers.length === 0 ? (
            <p className="text-xs text-body-muted italic py-6 text-center">
              No local customers recorded yet.
            </p>
          ) : (
            customers.map((cust) => (
              <div key={cust.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                <div>
                  <div className="font-semibold text-plum-royal">{cust.name}</div>
                  <div className="text-[11px] font-mono text-body-muted">
                    {cust.phone}
                    {cust.visitCount > 0 && ` • ${cust.visitCount} visits`}
                    {cust.totalSpentPaise > 0 && ` • ₹${paiseToRupees(cust.totalSpentPaise).toFixed(2)}`}
                  </div>
                  {cust.notes && <div className="text-[10px] text-body-muted italic">{cust.notes}</div>}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {onSelectCustomerForOrder && (
                    <button
                      type="button"
                      onClick={() => {
                        onSelectCustomerForOrder(cust);
                        onClose();
                      }}
                      className="px-2.5 py-1 rounded-full bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-semibold cursor-pointer"
                    >
                      Attach to Order
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setForm({ id: cust.id, name: cust.name, phone: cust.phone, notes: cust.notes || '' })}
                    className="p-1.5 rounded-lg hover:bg-lavender-100 text-plum-royal cursor-pointer"
                    title="Edit Customer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDelete(cust.id)}
                    className="p-1.5 rounded-lg hover:bg-red-50 text-red-600 cursor-pointer"
                    title="Delete Customer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/* ========================================================================== */
/* TAB 3: LOCAL STAFF & PINS (MANAGER ONLY)                                   */
/* ========================================================================== */

function StaffTab({ actor, onStaffChanged, setError, setFeedback }) {
  const [staffList, setStaffList] = useState([]);
  const [form, setForm] = useState({
    id: null,
    fullName: '',
    username: '',
    role: 'CASHIER',
    active: true,
    pin: '',
    confirmPin: '',
  });

  const loadStaff = useCallback(async () => {
    const list = await getLocalStaffList();
    setStaffList(list);
  }, []);

  useEffect(() => {
    loadStaff();
  }, [loadStaff]);

  const resetForm = () =>
    setForm({ id: null, fullName: '', username: '', role: 'CASHIER', active: true, pin: '', confirmPin: '' });

  const handleSaveStaff = async (e) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);

    if (form.pin && form.pin !== form.confirmPin) {
      setError('PIN and Confirmation PIN do not match.');
      return;
    }

    try {
      await saveLocalStaffWithPin(
        {
          id: form.id,
          fullName: form.fullName,
          username: form.username,
          role: form.role,
          active: form.active,
          pin: form.pin || undefined,
        },
        { actorRole: actor.role, actorId: actor.id }
      );
      resetForm();
      await loadStaff();
      await onStaffChanged?.();
      setFeedback('Local staff account saved with PBKDF2 PIN protection.');
    } catch (err) {
      setError(err.message);
    }
  };

  const handleToggleActive = async (member) => {
    setError(null);
    setFeedback(null);
    try {
      await saveLocalStaffWithPin(
        {
          id: member.id,
          fullName: member.fullName,
          username: member.username,
          role: member.role,
          active: !member.active,
        },
        { actorRole: actor.role, actorId: actor.id }
      );
      await loadStaff();
      await onStaffChanged?.();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleDelete = async (member) => {
    setError(null);
    setFeedback(null);
    try {
      await deleteLocalStaffRecord(member.id, { actorRole: actor.role, actorId: actor.id });
      await loadStaff();
      await onStaffChanged?.();
      setFeedback('Staff account deleted.');
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
      <div className="lg:col-span-5 bg-white rounded-2xl border border-lavender-200 p-4 space-y-3 self-start">
        <h3 className="font-serif font-bold text-sm text-plum-royal">
          {form.id ? 'Edit Staff Account / Reset PIN' : 'Add Local POS Staff'}
        </h3>
        <form onSubmit={handleSaveStaff} className="space-y-2.5 text-xs">
          <input
            type="text"
            value={form.fullName}
            onChange={(e) => setForm((p) => ({ ...p, fullName: e.target.value }))}
            placeholder="Full Name *"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
          <div className="grid grid-cols-2 gap-2">
            <input
              type="text"
              value={form.username}
              disabled={Boolean(form.id)}
              onChange={(e) => setForm((p) => ({ ...p, username: e.target.value.toLowerCase().replace(/\s+/g, '') }))}
              placeholder="Username *"
              className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono disabled:opacity-60"
            />
            <select
              value={form.role}
              onChange={(e) => setForm((p) => ({ ...p, role: e.target.value }))}
              className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
            >
              <option value="CASHIER">Cashier</option>
              <option value="MANAGER">Manager</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              type="password"
              inputMode="numeric"
              maxLength={8}
              value={form.pin}
              onChange={(e) => setForm((p) => ({ ...p, pin: e.target.value.replace(/\D/g, '') }))}
              placeholder={form.id ? 'New PIN (optional)' : '4-8 Digit PIN *'}
              className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
            />
            <input
              type="password"
              inputMode="numeric"
              maxLength={8}
              value={form.confirmPin}
              onChange={(e) => setForm((p) => ({ ...p, confirmPin: e.target.value.replace(/\D/g, '') }))}
              placeholder="Confirm PIN"
              className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
            />
          </div>
          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              className="flex-1 py-2 px-3 rounded-xl bg-plum-royal hover:bg-plum-dark text-ivory font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-gold" />
              <span>{form.id ? 'Save Changes' : 'Create Staff Account'}</span>
            </button>
            {form.id && (
              <button
                type="button"
                onClick={resetForm}
                className="px-3 py-2 rounded-xl bg-lavender-100 text-plum-royal font-semibold cursor-pointer"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>

      <div className="lg:col-span-7 bg-white rounded-2xl border border-lavender-200 p-4 space-y-2.5">
        <div className="text-xs font-bold text-plum-royal uppercase tracking-wider">
          Registered Local Operators ({staffList.length})
        </div>
        <div className="divide-y divide-lavender-100 max-h-80 overflow-y-auto">
          {staffList.map((member) => {
            const isSelf = Number(member.id) === Number(actor?.id);
            return (
              <div key={member.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                <div>
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-plum-royal">{member.fullName}</span>
                    <span className="text-[10px] font-mono text-body-muted">@{member.username}</span>
                    {isSelf && (
                      <span className="text-[9px] px-1.5 py-0.5 rounded bg-gold/20 text-plum-royal font-bold">
                        YOU
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-body-muted mt-0.5">
                    Role: <strong>{member.role}</strong> • Status:{' '}
                    <span className={member.active ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'}>
                      {member.active ? 'Active' : 'Disabled'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={isSelf}
                    onClick={() => handleToggleActive(member)}
                    className={`px-2.5 py-1 rounded-full text-[10px] font-bold border disabled:opacity-40 cursor-pointer ${
                      member.active
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-red-50 text-red-700 border-red-200'
                    }`}
                  >
                    {member.active ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setForm({
                        id: member.id,
                        fullName: member.fullName,
                        username: member.username,
                        role: member.role,
                        active: member.active,
                        pin: '',
                        confirmPin: '',
                      })
                    }
                    className="p-1.5 rounded-lg hover:bg-lavender-100 text-plum-royal cursor-pointer"
                    title="Edit Staff / Reset PIN"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={isSelf}
                    onClick={() => handleDelete(member)}
                    className="p-1.5 rounded-lg hover:bg-red-50 text-red-600 disabled:opacity-40 cursor-pointer"
                    title="Delete Staff"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ========================================================================== */
/* TAB 4: LOCAL STORE SETTINGS (MANAGER ONLY, NO FAKE BUSINESS DATA)          */
/* ========================================================================== */

function SettingsTab({ actor, onSettingsUpdated, setError, setFeedback }) {
  const [form, setForm] = useState({
    restaurantName: '',
    tagline: '',
    address: '',
    phone: '',
    footerText: '',
    gstEnabled: false,
    gstin: '',
    cgstRate: 0,
    sgstRate: 0,
  });

  useEffect(() => {
    getLocalRestaurantSettings().then((s) => {
      setForm({
        restaurantName: s.restaurantName || '',
        tagline: s.tagline || '',
        address: s.address || '',
        phone: s.phone || '',
        footerText: s.footerText || '',
        gstEnabled: Boolean(s.gstEnabled),
        gstin: s.gstin || '',
        cgstRate: s.cgstRate ?? 0,
        sgstRate: s.sgstRate ?? 0,
      });
    });
  }, []);

  const handleSave = async (e) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    try {
      const saved = await saveLocalRestaurantSettings(form, { actorRole: actor?.role, actorId: actor?.id });
      setForm({
        restaurantName: saved.restaurantName || '',
        tagline: saved.tagline || '',
        address: saved.address || '',
        phone: saved.phone || '',
        footerText: saved.footerText || '',
        gstEnabled: Boolean(saved.gstEnabled),
        gstin: saved.gstin || '',
        cgstRate: saved.cgstRate ?? 0,
        sgstRate: saved.sgstRate ?? 0,
      });
      onSettingsUpdated?.(saved);
      setFeedback('Local restaurant & tax settings saved to IndexedDB.');
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <form onSubmit={handleSave} className="bg-white rounded-2xl border border-lavender-200 p-5 space-y-4 text-xs max-w-3xl">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block font-bold text-plum-royal mb-1">Restaurant Name</label>
          <input
            type="text"
            value={form.restaurantName}
            onChange={(e) => setForm((p) => ({ ...p, restaurantName: e.target.value }))}
            placeholder="Not configured"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
        </div>
        <div>
          <label className="block font-bold text-plum-royal mb-1">Tagline</label>
          <input
            type="text"
            value={form.tagline}
            onChange={(e) => setForm((p) => ({ ...p, tagline: e.target.value }))}
            placeholder="Not configured"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
        </div>
        <div className="sm:col-span-2">
          <label className="block font-bold text-plum-royal mb-1">Address (Receipt Header)</label>
          <input
            type="text"
            value={form.address}
            onChange={(e) => setForm((p) => ({ ...p, address: e.target.value }))}
            placeholder="Not configured"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
        </div>
        <div>
          <label className="block font-bold text-plum-royal mb-1">Phone Number</label>
          <input
            type="text"
            value={form.phone}
            onChange={(e) => setForm((p) => ({ ...p, phone: e.target.value }))}
            placeholder="Not configured"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono"
          />
        </div>
        <div>
          <label className="block font-bold text-plum-royal mb-1">Receipt Footer Note</label>
          <input
            type="text"
            value={form.footerText}
            onChange={(e) => setForm((p) => ({ ...p, footerText: e.target.value }))}
            placeholder="Not configured"
            className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-lavender-50/40"
          />
        </div>
      </div>

      <div className="pt-3 border-t border-lavender-200 space-y-3">
        <label className="flex items-center gap-2 font-bold text-plum-royal cursor-pointer">
          <input
            type="checkbox"
            checked={form.gstEnabled}
            onChange={(e) => setForm((p) => ({ ...p, gstEnabled: e.target.checked }))}
          />
          <span>Enable Local GST Billing</span>
        </label>

        {form.gstEnabled && (
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-xl bg-lavender-50/60 border border-lavender-200">
            <div>
              <label className="block font-semibold text-plum-royal mb-1">GSTIN (15 chars, optional)</label>
              <input
                type="text"
                maxLength={15}
                value={form.gstin}
                onChange={(e) => setForm((p) => ({ ...p, gstin: e.target.value.toUpperCase() }))}
                placeholder="Not configured"
                className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-white font-mono uppercase"
              />
            </div>
            <div>
              <label className="block font-semibold text-plum-royal mb-1">CGST Rate (%)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                max="50"
                value={form.cgstRate}
                onChange={(e) => setForm((p) => ({ ...p, cgstRate: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-white font-mono"
              />
            </div>
            <div>
              <label className="block font-semibold text-plum-royal mb-1">SGST Rate (%)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                max="50"
                value={form.sgstRate}
                onChange={(e) => setForm((p) => ({ ...p, sgstRate: e.target.value }))}
                className="w-full px-3 py-2 rounded-xl border border-lavender-200 bg-white font-mono"
              />
            </div>
          </div>
        )}
      </div>

      <div className="pt-2">
        <button
          type="submit"
          className="px-5 py-2.5 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold inline-flex items-center gap-2 shadow-soft cursor-pointer"
        >
          <Save className="w-4 h-4 text-gold" />
          <span>Save Local Settings</span>
        </button>
      </div>
    </form>
  );
}
