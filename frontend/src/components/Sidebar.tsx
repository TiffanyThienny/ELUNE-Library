import React, { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Users,
  BookOpen,
  Clock,
  Tag,
  BarChart3,
  ArrowLeft,
  Menu,
  X,
} from 'lucide-react';

export const AdminSidebar: React.FC = () => {
  const location = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);

  const navItems = [
    { label: 'Overview', path: '/admin', icon: LayoutDashboard },
    { label: 'Pending Reviews', path: '/admin/books/pending', icon: Clock },
    { label: 'All Books', path: '/admin/books', icon: BookOpen },
    { label: 'Users', path: '/admin/users', icon: Users },
    { label: 'Categories', path: '/admin/categories', icon: Tag },
    { label: 'Statistics', path: '/admin/statistics', icon: BarChart3 },
  ];

  const navContent = (
    <>
      <div className="space-y-6">
        <div>
          <div className="text-[10px] uppercase font-bold tracking-widest text-[#8C7355] px-3 mb-2">
            Admin Console
          </div>
          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = location.pathname === item.path;
              return (
                <Link
                  key={item.path}
                  to={item.path}
                  onClick={() => setMobileOpen(false)}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                    isActive
                      ? 'bg-[#2C2421] text-white shadow-2xs'
                      : 'text-[#665A4F] hover:bg-[#FAF7F2] hover:text-[#2C2421]'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </div>

      <div className="pt-4 border-t border-[#F2ECE1]">
        <Link
          to="/explore"
          onClick={() => setMobileOpen(false)}
          className="flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium text-[#8C7355] hover:bg-[#FAF7F2] hover:text-[#2C2421] transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          Back to Library
        </Link>
      </div>
    </>
  );

  return (
    <>
      {/* Mobile toggle button */}
      <button
        type="button"
        onClick={() => setMobileOpen(!mobileOpen)}
        className="md:hidden fixed top-20 left-4 z-50 p-2 rounded-xl bg-white border border-[#E8DFD3] shadow-md text-[#2C2421]"
        aria-label="Toggle admin menu"
      >
        {mobileOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
      </button>

      {/* Mobile overlay */}
      {mobileOpen && (
        <div
          className="md:hidden fixed inset-0 bg-black/30 z-40"
          onClick={() => setMobileOpen(false)}
        />
      )}

      {/* Mobile drawer */}
      <aside
        className={`md:hidden fixed top-0 left-0 z-40 w-64 bg-white border-r border-[#E8DFD3] min-h-screen p-4 flex flex-col justify-between transform transition-transform duration-200 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="pt-16">{navContent}</div>
      </aside>

      {/* Desktop sidebar */}
      <aside className="hidden md:flex w-64 bg-white border-r border-[#E8DFD3] min-h-[calc(100vh-4rem)] p-4 flex-col justify-between">
        {navContent}
      </aside>
    </>
  );
};
