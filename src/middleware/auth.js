import jwt from 'jsonwebtoken';
import { config } from '../config/index.js';
import prisma from '../database/prisma.js';
import { markUserOnline } from '../utils/presenceStore.js';

export const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required. No token provided.',
      });
    }

    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, config.jwtSecret);

    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        avatar: true,
        createdAt: true,
        employeeProfile: {
          select: {
            id: true,
            employeeId: true,
            department: true,
            designation: true,
            primarySkill: true,
            status: true,
            joiningDate: true,
          },
        },
      },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: 'Invalid token. User not found.',
      });
    }

    if (user.status === 'RESTRICTED') {
      return res.status(403).json({
        success: false,
        message: 'Account restricted. Please contact support.',
      });
    }

    req.user = user;
    markUserOnline(user.id, user.role);
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        message: 'Token expired. Please log in again.',
      });
    }
    return res.status(401).json({
      success: false,
      message: 'Invalid authentication token.',
    });
  }
};

export const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Administrator privileges required.',
    });
  }
  next();
};

export const requireEmployee = (req, res, next) => {
  if (!req.user || req.user.role !== 'EMPLOYEE') {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Employee privileges required.',
    });
  }
  next();
};

export const requireCustomer = (req, res, next) => {
  if (!req.user || req.user.role !== 'CUSTOMER') {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Customer privileges required.',
    });
  }
  next();
};

export const requireRole = (...roles) => (req, res, next) => {
  if (!req.user || !roles.includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: `Access denied. Permitted roles: ${roles.join(', ')}`,
    });
  }
  next();
};

export const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.split(' ')[1];
      const decoded = jwt.verify(token, config.jwtSecret);
      const user = await prisma.user.findUnique({
        where: { id: decoded.id },
        select: { id: true, name: true, email: true, role: true, status: true },
      });
      if (user && user.status !== 'RESTRICTED') {
        req.user = user;
      }
    }
  } catch {
    // Continue without user
  }
  next();
};

