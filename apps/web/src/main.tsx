import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { AppProviders } from './app';
import { rememberFirstTouch } from './acquisition';
import Help from './pages/Help';
import Home from './pages/Home';
import Install from './pages/Install';
import Legal from './pages/Legal';
import Library from './pages/Library';
import Detail from './pages/Detail';
import Faq from './pages/Faq';
import Features from './pages/Features';
import Pricing from './pages/Pricing';
import Login from './pages/Login';
import Register from './pages/Register';
import ForgotPassword from './pages/ForgotPassword';
import ResetPassword from './pages/ResetPassword';
import Settings from './pages/Settings';
import SelfHostedAsr from './pages/SelfHostedAsr';

rememberFirstTouch(); // 获取渠道（F18.1b）：第一次打开网站时记下来源

createRoot(document.getElementById('app')!).render(
  <StrictMode>
    <BrowserRouter>
      <AppProviders>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/features" element={<Features />} />
          <Route path="/pricing" element={<Pricing />} />
          <Route path="/faq" element={<Faq />} />
          <Route path="/install" element={<Install />} />
          <Route path="/terms" element={<Legal kind="terms" />} />
          <Route path="/privacy" element={<Legal kind="privacy" />} />
          <Route path="/login" element={<Login />} />
          <Route path="/register" element={<Register />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          <Route path="/settings" element={<Navigate to="/settings/translation" replace />} />
          <Route path="/settings/:tab" element={<Settings />} />
          <Route path="/help" element={<Help />} />
          <Route path="/help/self-hosted-asr" element={<SelfHostedAsr />} />
          <Route path="/library" element={<Library />} />
          <Route path="/library/:itemId" element={<Detail />} />
          {/* 任务进度页已取消（PLAN-005-v3，F10.7）：旧地址转到资料库 */}
          <Route path="/tasks" element={<Navigate to="/library" replace />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </AppProviders>
    </BrowserRouter>
  </StrictMode>,
);
